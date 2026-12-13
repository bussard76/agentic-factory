#!/usr/bin/env node
// agentic-factory CLI: init (onboarding), update, doctor, selfcheck. Node 22+, no dependencies.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { check } from "../controller/cli.mjs";
import { readyMode, readyProblems, statusOf } from "../controller/ticket.mjs";
import { KEEP_OPEN_FROM, controllerPlaces, controllerSession, createArgs, createdHandle, locateController } from "../controller/controller-terminal.mjs";
import { heartbeatCronCheckScript, heartbeatCronScript, heartbeatLabel, heartbeatPlist, statusWatchCronScript, statusWatchLabel, statusWatchPlist } from "./heartbeat-cron.mjs";
import { cloneDirOf, hostName, isThisMachine, sameRepository, machineId, markerFile, ownEntry, readMarker, sshUser, staleLimit } from "../front-agent/hosts.mjs";
import { patchJson } from "./json-patch.mjs";
import { RECORD, diffKeys, hash16, isConfig, isEditable, missingKeys, planPlacement, probeSource } from "./placement.mjs";
import { applyReadGrants } from "./read-grants.mjs";
import { copyTreeAtomic, withLock, writeFileAtomic } from "./safe-write.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const cwd = process.cwd();
const args = process.argv.slice(2);
const cmd = args[0];
// Each command's arguments and what it does: the overview and `agentic-factory <command> --help` print this text, and
// cli.mjs rejects an argument the text does not name (exit 2) before anything runs. --yes is accepted by every command.
const USAGE = {
  init: ["[--print-questions] [--answers <file>] [--keep-own-hooks] [--untracked-standard] [--experimental-terminal-runner]", "onboarding: ask the project's questions, write factory.config.json, copy handbooks, hooks, skills and bundles (--print-questions: the questions as JSON, nothing written; --answers <file>: answers as {id: value}; --keep-own-hooks: leave the project's hooks untouched, hooks.mode own; --untracked-standard: keep the standard out of the project's history; --experimental-terminal-runner: the unsupported plain-terminal runner)"],
  deviate: ["<path>", "make a generated file of the untracked standard the project's own: a tracked file that wins over the standard"],
  update: ["[--keep-own-hooks]", "re-render from a newer factory; locally changed files are kept, new versions land in .factory/new/"],
  "install-skills": ["[--all] [--force]", "install the Orca and coordination skills at user level (~/.claude/skills, ~/.agents/skills) on this host; required wherever a Controller or Front agent runs. --all for every vendored skill, --force to replace"],
  doctor: ["", "check config, hooks, tools, user-level skills, hosts and the controller's status"],
  selfcheck: ["", "(factory repo) syntax and placeholder check"],
  status: ["[--json]", "prerequisites, setup, the work in the repo and the phase with the next step (--json for the Front agent)"],
  start: ["[--keep-own-hooks]", "user-level skills, Front agent and Controller bundles, gate, load log and the Controller's session in Orca"],
  "this-machine": ["[<ssh target>] [--forget]", "say that a configured remote host IS the machine this runs on (its ssh target does not resolve here): the CLI then does locally what it would do over ssh. No target: show what is recorded. --forget: take the record away"],
};
const commandHelp = (c) => `Usage: agentic-factory ${c}${USAGE[c][0] ? ` ${USAGE[c][0]}` : ""}\n  ${USAGE[c][1]}\nEvery command also takes --yes (take defaults).`;
if (Object.hasOwn(USAGE, cmd)) check(args.slice(1), commandHelp(cmd), `agentic-factory ${cmd}`);
const flag = (f) => args.includes(f);
const opt = (f, d) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : d; };
const yes = flag("--yes");
// The Front agent runs the onboarding as a conversation: `init --print-questions` lists the questions (with the
// answers given so far) as JSON and changes nothing; `init --answers <file>` runs init with the human's answers.
const printQuestions = cmd === "init" && flag("--print-questions");
const answersFile = opt("--answers");
const presetAnswers = answersFile ? JSON.parse(fs.readFileSync(answersFile, "utf8")) : {};
const batch = yes || printQuestions || Boolean(answersFile);
const sh = (c, a, o = {}) => { try { return execFileSync(c, a, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], ...o }).trim(); } catch { return ""; } };
const has = (bin) => spawnSync("sh", ["-c", `command -v ${bin}`], { stdio: "ignore" }).status === 0;
const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
// In --print-questions mode stdout carries only the JSON; printed lines become the context of the next question.
let sayBuffer = [];
const say = (s = "") => (printQuestions ? sayBuffer.push(String(s).trim()) : console.log(s));

// Only the interactive init reads the keyboard; any other command would otherwise wait for stdin to close.
const rl = batch || cmd !== "init" ? null : readline.createInterface({ input: process.stdin, output: process.stdout });
// Every question asked, in order, for --print-questions (and to validate --answers).
const asked = [];
const validAnswerIds = ["project.name", "project.repo", "project.humanName", "project.language", "rhythm.mode", "steering.mode", "agents.default", "architecture.mode", ...["small", "default", "large"].map((t) => `agents.models.${t}`), "hosts.where", "hosts.remote.name", "hosts.remote.ssh", "hosts.remote.sshConfig", "hosts.remote.orcaEnvironment", "hosts.controller", "hosts.controller.controllerDir", "hosts.frontAgent.kind", "hosts.frontAgent.bot", "capacity.calibration", "agents.calibration", ...["install", "typecheck", "lint", "unit", "verify", "e2e"].map((k) => `commands.${k}`), "preview.enabled", "preview.port", "preview.command", "reviews.maxRounds", "design.tool", "docsOnly.enabled", "rules.confirm", "skills.installNow"];
function validateAnswers() {
  if (!answersFile) return;
  if (!presetAnswers || typeof presetAnswers !== "object" || Array.isArray(presetAnswers)) { console.error("--answers: expected an object keyed by question id"); process.exit(1); }
  for (const [id, value] of Object.entries(presetAnswers)) {
    if (!validAnswerIds.includes(id)) { console.error(`--answers: unknown id "${id}"; valid ids: ${validAnswerIds.join(", ")}`); process.exit(1); }
    if (["preview.port", "reviews.maxRounds"].includes(id) && !/^\d+$/.test(String(value ?? "").trim())) { console.error(`--answers: "${id}" must be a number`); process.exit(1); }
    if (id === "reviews.maxRounds" && Number(value) < 1) { console.error(`--answers: "${id}" must be at least 1`); process.exit(1); }
    if (["project.name", "hosts.remote.name", "hosts.remote.ssh"].includes(id) && (value == null || !String(value).trim())) { console.error(`--answers: "${id}" must not be empty`); process.exit(1); }
    const choices = { "project.language": ["en", "de"], "rhythm.mode": ["day-plan-night-build", "continuous", "custom"], "steering.mode": ["github-issues", "orca-tasks"], "agents.default": ["codex", "claude", "pi"], "hosts.where": ["local", "both", "remote"], "hosts.frontAgent.kind": ["terminal", "orca-bot"], "capacity.calibration": ["auto", "manual"], "agents.calibration": ["auto", "manual"], "preview.enabled": ["yes", "no"], "design.tool": ["figma", "pencil", "none"], "docsOnly.enabled": ["yes", "no"], "rules.confirm": ["yes", "no"], "skills.installNow": ["yes", "no"] }[id];
    if (id === "hosts.frontAgent.bot" && (value == null || !String(value).trim())) { console.error(`--answers: "${id}" must not be empty (the bot's name as \`orca bot list\` shows it)`); process.exit(1); }
    if (id === "hosts.controller.controllerDir" && (value == null || !String(value).trim())) { console.error(`--answers: "${id}" must not be empty`); process.exit(1); }
    const normalized = typeof value === "boolean" ? (value ? "yes" : "no") : String(value ?? "");
    if (choices && !choices.includes(normalized)) { console.error(`--answers: "${id}" must be one of ${choices.join(", ")} (got "${normalized}")`); process.exit(1); }
  }
  if ("hosts.frontAgent.bot" in presetAnswers && (presetAnswers["hosts.frontAgent.kind"] ?? "terminal") !== "orca-bot") { console.error('--answers: "hosts.frontAgent.bot" only goes with "hosts.frontAgent.kind": "orca-bot"'); process.exit(1); }
  if (!printQuestions && presetAnswers["rules.confirm"] !== "yes") { console.error('--answers: "rules.confirm" must be present and yes'); process.exit(1); }
}
const takeContext = () => { const c = sayBuffer.filter(Boolean).join("\n"); sayBuffer = []; return c; };
function preset(id, options) {
  if (!(id in presetAnswers)) return undefined;
  let v = presetAnswers[id];
  if (options && typeof v === "boolean") v = v ? "yes" : "no";
  v = v === null ? "" : String(v);
  if (options && !options.some((o) => o.value === v)) { console.error(`--answers: "${id}" must be one of ${options.map((o) => o.value).join(", ")} (got "${v}")`); process.exit(1); }
  return v;
}
// The Orca executable: ORCA_CLI_COMMAND if set; on Linux outside an Orca terminal `orca-ide` (bare `orca` is the GNOME screen reader there).
const ORCA_BIN = process.env.ORCA_CLI_COMMAND ?? (process.platform === "linux" && !process.env.ORCA_TERMINAL && has("orca-ide") ? "orca-ide" : "orca");
async function ask(id, question, options, def) {
  // One question at a time, recommended option first. With --yes, the default is taken; with --answers, the given one.
  const given = preset(id, options);
  asked.push({ id, type: "choice", question: question.trim(), context: takeContext() || undefined, options: options.map(({ label, value, hint }) => ({ value, label, ...(hint ? { hint } : {}) })), recommended: def, answer: given ?? null });
  if (given !== undefined) return given;
  if (batch) return def;
  say(`\n${question}`);
  options.forEach((o, i) => say(`  ${i + 1}) ${o.label}${o.value === def ? "  (recommended)" : ""}${o.hint ? `\n     ${o.hint}` : ""}`));
  const a = (await rl.question(`> [${options.findIndex((o) => o.value === def) + 1}] `)).trim();
  if (!a) return def;
  const n = Number(a);
  return n >= 1 && n <= options.length ? options[n - 1].value : a;
}
// Enter keeps the default; a single "-" clears the value (for optional commands).
async function askText(id, question, def) {
  const given = preset(id);
  asked.push({ id, type: "text", question: question.trim(), context: takeContext() || undefined, recommended: def ?? "", answer: given ?? null });
  if (given !== undefined) return given;
  if (batch) return def;
  const a = (await rl.question(`\n${question} [${def || "none"}] (Enter = keep, - = none) `)).trim(); return a === "-" ? "" : a || def; }

// --- detection -----------------------------------------------------------------------------------
function detect() {
  const remote = sh("git", ["config", "--get", "remote.origin.url"]);
  // A filesystem remote (the local bare remote, any path) says nothing about the project: the directory name does.
  const isFsRemote = /^(\.\.?\/|\/|~|file:)/.test(remote);
  const repo = isFsRemote ? `local:${path.resolve(cwd, remote.replace(/^file:\/\//, "").replace(/^~/, os.homedir()))}` : remote.replace(/^git@github\.com:/, "github.com/").replace(/^https?:\/\//, "").replace(/\.git$/, "");
  const name = path.basename(remote && !isFsRemote ? repo : cwd);
  const pkg = fs.existsSync("package.json") ? JSON.parse(fs.readFileSync("package.json", "utf8")) : {};
  const scripts = pkg.scripts ?? {};
  // Package manager: the lockfile decides; else package.json → packageManager (corepack) or engines; else the first of
  // pnpm/npm/yarn on PATH, else npm. init runs this manager once and commits its lockfile, so never guess wrong.
  const declared = /^(pnpm|npm|yarn)\b/.exec(pkg.packageManager ?? "")?.[1] ?? ["pnpm", "yarn", "npm"].find((m) => pkg.engines?.[m]);
  const pm = fs.existsSync("pnpm-lock.yaml") ? "pnpm" : fs.existsSync("yarn.lock") ? "yarn" : fs.existsSync("package-lock.json") ? "npm" : declared ?? ["pnpm", "npm", "yarn"].find(has) ?? "npm";
  const run = (s) => (scripts[s] ? `${pm} ${pm === "npm" ? "run " : ""}${s}` : "");
  const figma = (() => { try { const r = spawnSync("curl", ["-s", "-m", "1", "-o", "/dev/null", "-w", "%{http_code}", "http://127.0.0.1:3845/mcp"], { encoding: "utf8" }); return /^(2|4)/.test(r.stdout); } catch { return false; } })();
  return {
    repo, name, github: /github\.com/.test(repo), pm, scripts,
    // Frozen installs need a lockfile; without one, a plain install (the first wave would otherwise fail on `npm ci`).
    hasLock: fs.existsSync("pnpm-lock.yaml") || fs.existsSync("yarn.lock") || fs.existsSync("package-lock.json"),
    // Nothing to install without a package.json: a proposal is only made from what the project has.
    commands: { install: !fs.existsSync("package.json") ? "" : !(fs.existsSync("pnpm-lock.yaml") || fs.existsSync("yarn.lock") || fs.existsSync("package-lock.json")) ? `${pm} install` : pm === "pnpm" ? "pnpm install --frozen-lockfile" : pm === "npm" ? "npm ci" : "yarn install --frozen-lockfile", typecheck: run("typecheck") || run("check-types"), lint: run("lint"), unit: run("test:unit") || run("test"), verify: run("verify") || run("test"), e2e: run("test:e2e") || run("e2e"), release: [run("e2e:compose"), run("test:images")].filter(Boolean) },
    tools: { orca: has("orca") || has("orca-ide"), codex: has("codex"), claude: has("claude"), pi: has("pi"), gh: has("gh"), figma },
  };
}

// ~/controller is the default Controller directory. Where it already holds another project's Controller (its
// factory.config.json names another project), a directory of this project's own is proposed instead. Only a Controller
// on this machine can be looked at; `start` checks a remote host's directory.
let otherOwner = "";
function proposeControllerDir(name, local) {
  if (!local) return "~/controller";
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(expandHome("~/controller"), "factory.config.json"), "utf8")).project?.name;
    if (owner && owner !== name) { otherOwner = owner; return `~/controller-${String(name).replace(/[^A-Za-z0-9._-]+/g, "-")}`; }
  } catch {}
  return "~/controller";
}

// --- init ------------------------------------------------------------------------------------------
async function init() {
  if (flag("--untracked-standard")) {
    if (flag("--keep-own-hooks")) { say("--untracked-standard cannot be combined with --keep-own-hooks yet: new worktrees get the standard through a factory hook. Without --keep-own-hooks your hooks stay where they are and run first."); process.exit(1); }
    // husky's prepare script sets core.hooksPath on every install, which would switch the review gate off for the whole clone.
    const prepare = fs.existsSync("package.json") ? JSON.parse(fs.readFileSync("package.json", "utf8")).scripts?.prepare ?? "" : "";
    const foreign = sh("git", ["config", "--show-origin", "--get-all", "core.hooksPath"]).split("\n").filter((l) => l && !/^file:\.git\/config(\t|$)/.test(l));
    const hooksDir = path.join(sh("git", ["rev-parse", "--git-common-dir"]) || ".git", "hooks");
    if (fs.lstatSync(hooksDir, { throwIfNoEntry: false })?.isSymbolicLink()) { say(`--untracked-standard: ${hooksDir} is a link, so the factory's hooks would be written into whatever it points at, possibly tracked files. Nothing was changed.`); process.exit(1); }
    // Excluded and not tracked, such a file would vanish from git status, and a later merge would overwrite it without a word.
    const tracked = sh("git", ["ls-files"]).split("\n");
    const lstat = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
    if (lstat("docs") && !(fs.existsSync("docs") && fs.statSync("docs").isDirectory())) { say("--untracked-standard: `docs` is not a directory here, and the factory needs a directory of that name for ADRs and reviews. Nothing was changed."); process.exit(1); }
    // A parent that is a link (a tracked .claude/skills) or a file (a tracked file named docs) leaves nothing to hide.
    const inTheWay = standardPaths().filter((p) => { const stat = lstat(p); return stat && !stat.isSymbolicLink() && !lstat(path.dirname(p))?.isSymbolicLink() && !tracked.some((t) => t === p || t.startsWith(`${p}/`)); });
    if (inTheWay.length) { say(`--untracked-standard: these untracked files sit where the factory's standard goes: ${inTheWay.join(", ")}. Commit them, then they count as this project's deviation, or move them. Nothing was changed.`); process.exit(1); }
    if (foreign.length) { say(`--untracked-standard: a core.hooksPath is set outside this clone's config (${foreign[0].split("\t")[0]}), so git would not run the factory's hooks and there would be no review gate. Remove it first. Nothing was changed.`); process.exit(1); }
    if (fs.existsSync(".husky") || /husky/.test(prepare) || hooksSetup().layout === "husky") { say("--untracked-standard does not support husky yet: every install would switch the factory's hooks off for this clone (F44 in the factory's debt.md). Nothing was changed."); process.exit(1); }
    if (isAdopted() && !minimal(readConfig())) { say("--untracked-standard: this project already tracks the standard, and switching an existing project is not built yet. Nothing was changed."); process.exit(1); }
  }
  validateAnswers();
  say(`agentic-factory ${PKG.version}: onboarding for ${cwd}`);
  const emit = (o) => { console.log(JSON.stringify(o, null, 2)); process.exit(0); };
  if (spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { stdio: "ignore" }).status !== 0) { if (printQuestions) emit({ blocker: "not a git repository: run `git init` first", questions: [] }); say("Not a git repository. Run `git init` first."); process.exit(1); }
  const d = detect();
  // A re-run on an initialised project is an update: keep the project's recorded answers, refresh the files, commit nothing.
  if (printQuestions && isAdopted()) emit({ initialised: true, questions: [], next: "already initialised: run `status`, and `start` if the Controller is not running" });
  if (isAdopted()) {
    say("Already initialised (factory.config.json and .factory/manifest.json exist). Refreshing from the recorded answers; change answers by editing factory.config.json. Nothing is committed.");
    await initNonInteractiveRefresh();
    rl?.close();
    return;
  }
  // Every script fetches origin and merges origin/<main>. A repo without a remote gets a local bare one, so the
  // first wave works on a single machine; replace it with a real remote any time (git remote set-url origin …).
  const needsRemote = !sh("git", ["remote"]);
  const bare = path.join(os.homedir(), ".factory-remotes", `${d.name}-${hash(cwd).slice(0, 6)}.git`);
  if (needsRemote) d.repo = `local:${bare}`;
  const createRemote = () => {
    // Keyed by name plus a hash of the absolute path, so two projects with the same directory name never share a remote.
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    const existed = fs.existsSync(bare);
    const branch = sh("git", ["branch", "--show-current"]) || "main";
    if (!existed) spawnSync("git", ["init", "-q", "--bare", "-b", branch, bare]);
    spawnSync("git", ["remote", "add", "origin", bare]);
    // An empty repository (git init, no commit yet) has nothing to push; the adoption commit pushes with -u later. An
    // existing bare must then be empty too, or it is a leftover of another attempt with a different history.
    const foreign = () => { spawnSync("git", ["remote", "remove", "origin"]); say(`The existing local bare remote ${bare} holds a different history. Remove it (rm -rf "${bare}") or add your own remote (git remote add origin <url>), then run init again. origin was not kept.`); process.exit(1); };
    if (sh("git", ["rev-parse", "--verify", "-q", "HEAD"])) {
      const p = spawnSync("git", ["push", "-q", "-u", "origin", branch], { encoding: "utf8" });
      if (p.status !== 0) foreign();
    } else if (existed && sh("git", ["-C", bare, "rev-parse", "--verify", "-q", "HEAD"])) foreign();
    say(`No remote found: ${existed ? "using the existing" : "created a"} local bare remote at ${bare} as origin (replace it later with git remote set-url origin <url>).`);
  };
  const c = JSON.parse(fs.readFileSync(path.join(ROOT, "factory.config.example.json"), "utf8"));
  delete c.$comment;
  c.factoryVersion = PKG.version;
  if (flag("--untracked-standard")) c.footprint = "minimal";
  c.project.adoptedOn = process.env.FACTORY_TODAY ?? new Date().toISOString().slice(0, 10);
  c.project.name = await askText("project.name", "1. Project name (used for branches, worktrees, locks, the preview)?", d.name);
  c.project.repo = await askText("project.repo", "   Repository?", d.repo || `github.com/<owner>/${c.project.name}`);
  c.project.mainBranch = sh("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).replace("origin/", "") || sh("git", ["branch", "--show-current"]) || "main";
  c.project.humanName = await askText("project.humanName", "2. Who is the human the agents work for (name as the handbooks should address them)?", os.userInfo().username);
  const langDefault = /^de/i.test(process.env.LANG ?? process.env.LC_ALL ?? "") ? "de" : "en";
  c.project.language = await ask("project.language", "   In which language should the human-facing workflow guide be written?", [{ label: "English", value: "en" }, { label: "Deutsch", value: "de" }], langDefault);
  c.rhythm.mode = await ask("rhythm.mode", "3. Working rhythm?", [
    { label: "Day: plan, test, decide. Night: the Controller builds unattended. Morning handover.", value: "day-plan-night-build" },
    { label: "Continuous: build whenever signed-off work exists; questions as they arise", value: "continuous" },
    { label: "Custom quiet hours (edit rhythm.quietHours afterwards)", value: "custom" }], "day-plan-night-build");
  c.steering.mode = await ask("steering.mode", "4. Where do tickets live?", [
    { label: "GitHub issues (labels, native blocking; wayfinder maps visible in the tracker)", value: "github-issues" },
    { label: "Task files docs/tasks/T<n>-*.md (everything in git, no tracker)", value: "orca-tasks" }], d.github && d.tools.gh ? "github-issues" : "orca-tasks");
  // Orca is a prerequisite: workers, worktrees, terminals, messages and remote hosts all run through it.
  // The plain-terminal runner exists for experiments only (--experimental-terminal-runner).
  const skipOrca = process.env.FACTORY_SKIP_ORCA === "1";   // tests only: never touch the local Orca
  c.agents.runner = flag("--experimental-terminal-runner") ? "terminal" : "orca";
  let orcaRunning = false;
  if (c.agents.runner === "orca" && !skipOrca) {
    if (!d.tools.orca) {
      if (printQuestions) emit({ blocker: "Orca is required and its CLI (orca / orca-ide) is not on this machine: install it (https://github.com/stablyai/orca) and start it", questions: [] });
      say(`\nOrca is required and its CLI (orca / orca-ide) is not on this machine. Install Orca (https://github.com/stablyai/orca), start it, then run init again.\n(For experiments without Orca: --experimental-terminal-runner. Unsupported.)`);
      process.exit(1);
    }
    orcaRunning = /"ok":\s*true/.test(sh(ORCA_BIN, ["status", "--json"]));
    say(orcaRunning ? `5. Orca: installed and running (${ORCA_BIN}).` : `5. Orca: installed but not running. Start it with \`${ORCA_BIN} open --json\`; the repo is registered with Orca when it runs.`);
  } else if (c.agents.runner === "terminal") say("5. Runner: plain terminals (experimental, unsupported).");
  c.agents.default = await ask("agents.default", "6. Default agent CLI for workers?", [{ label: "Codex", value: "codex" }, { label: "Claude Code", value: "claude" }, { label: "Pi", value: "pi" }], d.tools.codex ? "codex" : d.tools.claude ? "claude" : "pi");
  if (c.agents.default === "claude") { c.agents.models = { small: "haiku", default: "sonnet", large: "opus" }; c.agents.fallback = { agent: "codex", models: { small: "gpt-6-luna", default: "gpt-6.1-terra", large: "gpt-6.1-sol" }, quotaThresholdPercent: 10 }; }
  for (const t of ["small", "default", "large"]) c.agents.models[t] = await askText(`agents.models.${t}`, `   Model for the "${t}" tier (as the ${c.agents.default} CLI names it; a starting value, calibrated later)?`, c.agents.models[t]);
  const where = await ask("hosts.where", "7. Where do workers run? (a remote server is an option, not a must; you can add more hosts later)", [
    { label: "Only on this machine", value: "local" },
    { label: "On this machine and on one remote server (ssh alias)", value: "both" },
    { label: "Only on a remote server", value: "remote" }], "local");
  // projectDir is the explicit checkout path, so the project name may differ from the directory name.
  const localHost = { name: "local", kind: "local", projectDir: cwd.replace(os.homedir(), "~"), projectsDir: path.dirname(cwd).replace(os.homedir(), "~"), workspacesDir: "~/orca/workspaces", orcaEnvironment: "", orcaRepoId: "", capacity: { suiteWorkersMax: 2, readOnlyWorkersMax: 2 } };
  const remoteHost = { name: "build-server", kind: "remote", ssh: "build-server", sshConfig: "", projectsDir: "~/projects", workspacesDir: "~/orca/workspaces", orcaEnvironment: "", orcaRepoId: "", capacity: { suiteWorkersMax: 8, readOnlyWorkersMax: 6, gate: { unitSlots: 3, e2eSlots: 2 } } };
  if (where !== "local") {
    remoteHost.name = await askText("hosts.remote.name", "   Name of the remote host?", "build-server");
    remoteHost.ssh = await askText("hosts.remote.ssh", "   SSH alias for it (from your ssh config)?", remoteHost.name);
    remoteHost.sshConfig = await askText("hosts.remote.sshConfig", "   Path to an ssh config file, or empty for ~/.ssh/config?", "");
    if (c.agents.runner === "orca") remoteHost.orcaEnvironment = await askText("hosts.remote.orcaEnvironment", "   Saved Orca environment name (set later in hosts.workers[].orcaEnvironment if unknown)?", "");
  }
  c.hosts.workers = where === "local" ? [localHost] : where === "both" ? [localHost, remoteHost] : [remoteHost];
  // Register this repo with the local Orca so the local host has its repo id (remote hosts register on the server).
  c.hosts.controller = { host: await ask("hosts.controller", "8. Where does the Controller run?", c.hosts.workers.map((h) => ({ label: h.kind === "local" ? "On this machine (a second agent session next to the Front agent)" : `On ${h.name} (unattended, survives this machine sleeping)`, value: h.name })), c.hosts.workers.at(-1).name), controllerDir: "~/controller" };
  const ctlHost = c.hosts.workers.find((h) => h.name === c.hosts.controller.host);
  const proposedDir = proposeControllerDir(c.project.name, ctlHost.kind === "local");
  if (proposedDir !== "~/controller") say(`   ~/controller already holds the Controller of another project on this machine (${otherOwner}), so a directory of its own is proposed.`);
  say("   `~` is expanded when something runs, by the process that reads it, also in terminals Orca starts. If that process has another HOME than this shell (a test HOME, another user), give an absolute path.");
  c.hosts.controller.controllerDir = await askText("hosts.controller.controllerDir", "   Directory for the Controller's bundle and files (one per project on a host)?", proposedDir);
  c.hosts.frontAgent.kind = await ask("hosts.frontAgent.kind", "   Who is the Front agent, the one the human talks to?", [
    { label: "A terminal session in Orca (an agent CLI in this project, next to the Controller)", value: "terminal" },
    { label: "An Orca bot", value: "orca-bot", hint: "Create the bot in Orca first (orca bot create --offer; its owner accepts it). start then adds one automation that wakes it. docs/orca.md, 'Front agent as an Orca bot'." }], "terminal");
  if (c.hosts.frontAgent.kind === "orca-bot") {
    c.hosts.frontAgent.bot = (await askText("hosts.frontAgent.bot", "   Name of the Orca bot (exactly as `orca bot list` shows it)?", "")).trim();
    if (!c.hosts.frontAgent.bot && !printQuestions) { console.error("hosts.frontAgent.bot: a bot Front agent needs the bot's name (as `orca bot list` shows it). Nothing written."); process.exit(1); }
  }
  c.capacity.calibration.mode = await ask("capacity.calibration", "9. Capacity: the limits per host are starting values. Calibrate them automatically?", [{ label: "Auto: start low, raise step by step while the host stays quiet, lower on pressure; the audit verifies", value: "auto" }, { label: "Manual: use the configured limits as they are", value: "manual" }], "auto");
  c.agents.calibration = await ask("agents.calibration", "   Models: calibrate the tier per role from measured pass rates and rounds?", [{ label: "Auto", value: "auto" }, { label: "Manual: only recommend", value: "manual" }], "auto");
  say(`\n10. Commands the hooks, Testers and waves will run (package manager: ${d.pm}, from ${d.hasLock ? "the lockfile" : "package.json or PATH"}; edit factory.config.json to change). A command left empty means none was found in the project: nothing is invented, and the hooks and waves skip it until you set one:`);
  for (const k of ["install", "typecheck", "lint", "unit", "verify", "e2e"]) c.commands[k] = await askText(`commands.${k}`, `    ${k}?`, d.commands[k] ?? c.commands[k] ?? "");
  if (yes) for (const k of ["install", "typecheck", "lint", "unit", "verify", "e2e"]) say(`    ${k}: ${c.commands[k] || "(none)"}`);
  // Release gates come from the project's own scripts; the example config's gates belong to no project.
  c.commands.release = d.commands.release;
  c.hosts.frontAgent.preview.enabled = (await ask("preview.enabled", "11. Local preview that follows main on this machine (the human accepts there)?", [{ label: "Yes", value: "yes" }, { label: "No", value: "no" }], "yes")) === "yes";
  if (c.hosts.frontAgent.preview.enabled) { c.hosts.frontAgent.preview.port = Number(await askText("preview.port", "   Port?", "8180")); c.hosts.frontAgent.preview.command = await askText("preview.command", "   Start command?", d.scripts.dev ? `${d.pm} dev` : c.hosts.frontAgent.preview.command); c.hosts.frontAgent.preview.envFile = `~/.config/${c.project.name}/preview.env`; }
  c.reviews.maxRounds = Number(await askText("reviews.maxRounds", "12. Review rounds before a working feature is integrated and the rest becomes debt?", "2"));
  if (!Number.isInteger(c.reviews.maxRounds) || c.reviews.maxRounds < 1) { console.error("reviews.maxRounds must be a whole number of at least 1"); process.exit(1); }
  c.design = { tool: await ask("design.tool", "13. Design tool for stage 1 of outside-in?", [{ label: "Figma via its local MCP server", value: "figma" }, { label: "Pencil", value: "pencil" }, { label: "None for now", value: "none" }], d.tools.figma ? "figma" : "none"), exportDir: "design" };
  c.architecture = { mode: await ask("architecture.mode", "   Architecture document: should a Worker Architect create ARCHITECTURE.md and keep it current?", [{ label: "Yes", value: "architect", hint: "existing code: described as the first task; a new repo: after the first merged wave. An existing ARCHITECTURE.md is kept and checked. Reviews compare against it, and one Architect worker runs after each wave." }, { label: "No", value: "off", hint: "spec and conformance reviews still run, without a document to compare against" }], "architect") };
  // The one moment the setting needs no ticket: it rides the adoption commit. Later, factory.config.json on main changes only through a reviewed task (docs/testing.md).
  say("\n   Documentation-only changes: a task that changes only Markdown or images (and its own spec review and report) can skip its Tester round, if its ticket says so itself (`Level: 1` and `Documentation only: yes`, both when the work started and when the check runs). Its wave still runs the full gates once: only the Tester is saved. Off is the safe default. Turning it on later is a ticket through the normal review path, because the push gate reviews every change of factory.config.json on the main branch. Details: the factory's docs/testing.md, \"Documentation-only changes\".");
  c.docsOnly = { ...c.docsOnly, enabled: (await ask("docsOnly.enabled", "   Allow documentation-only tasks to skip their separate review?", [{ label: "No", value: "no", hint: "every task gets its Tester" }, { label: "Yes", value: "yes", hint: "only a ticket that declares itself a documentation ticket, and only Markdown and raster images in the docs allowlist; process files, tickets and agent instructions always keep their Tester" }], "no")) === "yes" };
  say("\n14. Hard rules (they go into AGENTS.md and docs/coordinator.md):\n  - no real data or secrets in the repo, .env never committed\n  - the factory has no outward effects: nothing changes outside the repo and the demo environment\n  - workers never push to main; --no-verify is forbidden\n  - tests run on demo data or a private copy, never on the original\n  - no real model calls in tests");
  if ((await ask("rules.confirm", "   Confirm all of them?", [{ label: "Yes", value: "yes" }, { label: "No, stop here", value: "no" }], "yes")) !== "yes") { say("Stopped. Nothing written."); process.exit(1); }
  const installNow = (await ask("skills.installNow", "15. Install the user-level skills on this machine now (needed by the Front agent here, and by the Controller if it runs here)?", [{ label: "Yes", value: "yes" }, { label: "Later (agentic-factory install-skills)", value: "no" }], "yes")) === "yes";
  // --print-questions: hand the questions to the Front agent and stop before anything is written. Follow-up questions
  // (remote host details, preview port) appear once the answer that opens them is in the answers file.
  if (printQuestions) {
    const open = asked.filter((q) => q.answer === null).map((q) => q.id);
    emit({ factory: PKG.version, project: cwd, detected: { name: d.name, repo: d.repo, packageManager: d.pm, tools: d.tools }, questions: asked, open,
      next: open.length ? "ask the open questions one at a time (recommended option first, say why it matters: docs/onboarding.md), write all answers as {id: value} to a file outside the repo, run --print-questions --answers <file> again until `open` is empty and no new question appears, then run init --answers <file>" : "all answered: run init --answers <file>" });
  }

  if (c.agents.runner === "orca" && orcaRunning && !skipOrca && where !== "remote") {
    const list = sh(ORCA_BIN, ["repo", "list", "--json"]);
    let id = (list.match(new RegExp(`"id":\\s*"([0-9a-f-]{36})"[^{}]*"path":\\s*"${cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`)) ?? [])[1];
    if (!id) { const added = sh(ORCA_BIN, ["repo", "add", "--path", cwd, "--json"]); id = (added.match(/"id":\s*"([0-9a-f-]{36})"/g) ?? []).map((m) => m.match(/[0-9a-f-]{36}/)[0]).at(-1); }
    if (id) { localHost.orcaRepoId = id; say(`   Registered with Orca: repo id ${id}.`); } else say("   Could not register the repo with Orca; set hosts.workers[].orcaRepoId by hand (orca repo add --path <repo> --json).");
  }
  if (needsRemote) createRemote();

  // --- write -----------------------------------------------------------------------------------
  const hadManifest = fs.existsSync(".factory/manifest.json");
  const manifest = { factoryVersion: PKG.version, files: {} };
  // A Node project without a lockfile gets one now, committed with the adoption: the hooks' lint would otherwise
  // install on first use and leave an untracked lockfile in every worktree, and waves could not install frozen.
  let lockfile = "";
  if (fs.existsSync("package.json") && !d.hasLock && !has(d.pm)) say(`\nNo lockfile and \`${d.pm}\` (the manager package.json names) is not installed: no install run; commands.install stays a plain install. Later: install ${d.pm}, run \`${d.pm} install\`, commit the lockfile, and set commands.install in factory.config.json to the frozen form (\`${d.pm === "pnpm" ? "pnpm install --frozen-lockfile" : d.pm === "npm" ? "npm ci" : "yarn install --frozen-lockfile"}\`).`);
  // An install command the human answered names the manager (npm install) and stays as answered; only the proposal
  // is turned into the frozen form once the lockfile exists.
  const answeredInstall = "commands.install" in presetAnswers || c.commands.install !== d.commands.install;
  const lockPm = (answeredInstall && /^(pnpm|npm|yarn)\b/.exec(c.commands.install)?.[1]) || d.pm;
  if (fs.existsSync("package.json") && !d.hasLock && has(lockPm)) {
    say(`\nNo lockfile: running \`${lockPm} install\` once (manager: ${lockPm}${lockPm !== d.pm ? `, from the install command you gave; package.json points to ${d.pm}` : ""}) so the lockfile can be committed with the adoption.`);
    const r = spawnSync(lockPm, ["install"], { stdio: "ignore" });
    lockfile = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock"].find(fs.existsSync) ?? "";
    if (r.status !== 0 || !lockfile) say("  install did not produce a lockfile; keeping the plain install command");
    else if (!answeredInstall) c.commands.install = lockPm === "pnpm" ? "pnpm install --frozen-lockfile" : lockPm === "npm" ? "npm ci" : "yarn install --frozen-lockfile";
  }
  // The hook mode is decided before rendering: the documents say which hooks enforce the gate.
  const setup = hooksSetup(), mode = hookMode(setup);
  c.hooks = { mode, dir: setup.dir, hooksPath: minimal(c) ? STANDARD_HOOKS : setup.hooksPath, layout: setup.layout };
  const vars = templateVars(c);
  const write = (rel, content, mode) => {
    const target = path.join(cwd, rel);
    if (fs.existsSync(target) && fs.readFileSync(target, "utf8") !== content) {
      const existing = JSON.parse(fs.existsSync(".factory/manifest.json") ? fs.readFileSync(".factory/manifest.json", "utf8") : "{}").files?.[rel];
      // A file we did not generate, or one changed since we generated it, is user-owned: keep it and never adopt
      // its hash as our baseline, so later runs keep it too. The new version lands in .factory/new/.
      if (!existing || existing !== hash(fs.readFileSync(target, "utf8"))) { say(`  keep   ${rel} (user-owned; new version at .factory/new/${rel})`); fs.mkdirSync(path.dirname(path.join(cwd, ".factory/new", rel)), { recursive: true }); fs.writeFileSync(path.join(cwd, ".factory/new", rel), content); manifest.files[rel] = existing ?? "user"; return; }
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content); if (mode) fs.chmodSync(target, mode);
    manifest.files[rel] = hash(content); say(`  write  ${rel}`);
  };
  say("\nWriting:");
  if (mode === "own") say(`  HOOKS: --keep-own-hooks: the project's hooks in ${setup.dir} stay as they are; the factory hooks are NOT installed. They must enforce the commit checks and the review gate on main themselves (hooks.mode = "own"). core.hooksPath is ${sh("git", ["config", "--local", "core.hooksPath"]) || "NOT set in this repository: the own hooks are not armed"}.`);
  if (mode === "merge" && minimal(c)) say(`  HOOKS: this repo has its own hooks in ${setup.dir}; they stay there unchanged and run first, called by the factory hook of the same name.`);
  if (mode === "merge" && !minimal(c)) {
    say(`  HOOKS: this repo has its own hooks in ${setup.dir} (${ownHookFiles(setup).join(", ")}${setup.layout === "husky" ? "; husky layout, core.hooksPath stays " + setup.hooksPath : ""}); each becomes <hook>.own and runs first inside the factory hook of the same name (hooks.mode = "merge").`);
    for (const own of keepOwnHooks(setup)) { manifest.files[own] = hash(fs.readFileSync(own, "utf8")); say(`  keep   ${own} (the project's own hook)`); }
  }
  write("factory.config.json", JSON.stringify(c, null, 2) + "\n");
  if (minimal(c)) {
    for (const rel of walk(path.join(ROOT, "templates"))) if (trackedInMinimal(rel)) write(templateTarget(rel, setup.dir), render(fs.readFileSync(path.join(ROOT, "templates", rel), "utf8"), vars));
    renderStandard(c, vars);
  } else {
    for (const rel of walk(path.join(ROOT, "templates"))) if (!skipTemplate(rel, mode)) write(templateTarget(rel, setup.dir), render(fs.readFileSync(path.join(ROOT, "templates", rel), "utf8"), vars), /\.githooks\/|tools\//.test(rel) ? 0o755 : undefined);
    write("docs/dev-workflow.md", absolutizeDocLinks(render(fs.readFileSync(path.join(ROOT, "docs", c.project.language === "de" ? "de/workflow.md" : "workflow.md"), "utf8"), vars), c.project.language));
    for (const rel of walk(path.join(ROOT, "skills"))) write(path.join(".agents/skills", rel), fs.readFileSync(path.join(ROOT, "skills", rel), "utf8"));
    if (!fs.existsSync(".claude")) fs.mkdirSync(".claude");
    if (!fs.existsSync(".claude/skills")) fs.symlinkSync("../.agents/skills", ".claude/skills");
  }
  // Bundles for the Controller host and the Front agent (copied to their hosts by `start`).
  for (const rel of walk(path.join(ROOT, "controller"))) write(path.join(".factory/controller", rel), render(fs.readFileSync(path.join(ROOT, "controller", rel), "utf8"), vars), /gate$|\.sh$/.test(rel) ? 0o755 : undefined);
  write(".factory/controller/factory.config.json", JSON.stringify(c, null, 2) + "\n");
  // The user-level skills the Controller and Front agent need on their host travel with the bundles.
  for (const s of USER_SKILLS) for (const rel of walk(path.join(ROOT, "skills", s))) write(path.join(".factory/controller/skills", s, rel), fs.readFileSync(path.join(ROOT, "skills", s, rel), "utf8"));
  for (const rel of walk(path.join(ROOT, "front-agent"))) write(path.join(".factory/front-agent", rel), render(fs.readFileSync(path.join(ROOT, "front-agent", rel), "utf8"), vars), /\.sh$/.test(rel) ? 0o755 : undefined);
  write(".factory/front-agent/factory.config.json", JSON.stringify(c, null, 2) + "\n");
  for (const rel of walk(path.join(ROOT, "server"))) write(path.join(".factory/server", rel), fs.readFileSync(path.join(ROOT, "server", rel), "utf8"), /\.sh$/.test(rel) ? 0o755 : undefined);
  fs.mkdirSync(".factory", { recursive: true });
  fs.writeFileSync(".factory/manifest.json", JSON.stringify(manifest, null, 2) + "\n");
  for (const dir of ["docs/reviews", "docs/reports", "docs/handoffs"]) { fs.mkdirSync(dir, { recursive: true }); if (!fs.existsSync(path.join(dir, ".gitkeep"))) fs.writeFileSync(path.join(dir, ".gitkeep"), ""); }
  if (!minimal(c)) appendGitignore(IGNORES(fs.existsSync("package.json")));
  // The adoption commit: only the files init wrote, committed with the ADR reference and pushed BEFORE the hooks are
  // armed, so origin/<main> carries AGENTS.md, the handbooks and the hooks for the first workers and the first wave.
  // A re-run on an initialised project is an update: no adoption commit (the hooks are armed; it could not be pushed).
  // package.json still untracked (a fresh repository): it goes in with the adoption, because the lockfile and
  // commands.install derive from it and a worktree without it cannot install.
  const untrackedPkg = fs.existsSync("package.json") && spawnSync("git", ["ls-files", "--error-unmatch", "package.json"], { stdio: "ignore" }).status !== 0;
  if (!hadManifest && untrackedPkg) say("  add    package.json (untracked; the install command and the lockfile depend on it)");
  const adopted = hadManifest ? "" : commitAdoption([...Object.keys(manifest.files), ...(lockfile ? [lockfile] : []), ...(untrackedPkg ? ["package.json"] : [])], c.project.mainBranch, vars.ADOPTION_ADR, minimal(c));
  // After the commit: from here on the standard is excluded, and the hooks are armed.
  if (minimal(c)) installStandard();
  if (hadManifest) say("  already initialised: files refreshed, nothing committed (commit the changes yourself, or use `agentic-factory update`)");
  const untracked = sh("git", ["status", "--porcelain", "--untracked-files=all"]).split("\n").filter((l) => l.startsWith("??")).map((l) => l.slice(3));
  if (!hadManifest && untracked.length) say(`  NOTE: still untracked, not on origin: ${untracked.slice(0, 8).join(", ")}${untracked.length > 8 ? ` (+${untracked.length - 8})` : ""}. Commit your project files before the first task.`);
  // Arm the hooks where they live: .githooks for the factory layout, the project's own directory (e.g. husky) in merge
  // mode, nothing in own mode.
  if (mode !== "own" && !minimal(c)) sh("git", ["config", "core.hooksPath", c.hooks.hooksPath]);
  if (installNow) { say("\nUser-level skills:"); installSkills(); }

  // --- the human's checklist -----------------------------------------------------------------
  const remote = c.hosts.workers.find((h) => h.kind === "remote");
  const ctl = c.hosts.workers.find((h) => h.name === c.hosts.controller.host);
  const steps = [
    adopted ? `Read docs/dev-workflow.md (the process) and ${minimal(c) ? "AGENTS.factory.md" : "AGENTS.md"} (the agents' rules). The adoption commit "Adopt agentic-factory (${vars.ADOPTION_ADR})" is on ${adopted}.${mode === "own" ? " Your own hooks stay in force; the factory hooks were not installed." : ` From now on protected files need an ADR reference in the commit message; try a commit without one to see the hook speak. A new or proposed ADR is committed by citing ${vars.ADOPTION_ADR} in the message; once accepted, cite the ADR itself.`}` : `Read docs/dev-workflow.md (the process) and ${minimal(c) ? "AGENTS.factory.md" : "AGENTS.md"} (the agents' rules). Commit the new files with a message that references the adoption ADR, e.g. \`git commit -m "Adopt agentic-factory (${vars.ADOPTION_ADR})"\`, and push to origin so workers and waves see them.`,
    remote && `Set up ${remote.name}: copy .factory/server/ there and follow docs/server-setup.md in the factory repo. Logins (gh, ${c.agents.default}, tailscale${c.agents.runner === "orca" ? ", Orca pairing" : ""}) are yours. Then put its Orca repo id into factory.config.json → hosts.workers[].orcaRepoId and run \`agentic-factory update\` to refresh the bundles.`,
    c.agents.runner === "orca" && !orcaRunning && `Orca: ${d.tools.orca ? `start it (\`${ORCA_BIN} open --json\`) and register the repo (\`${ORCA_BIN} repo add --path <repo> --json\`, id into hosts.workers[].orcaRepoId)` : "install it (https://github.com/stablyai/orca), then register the repo and put its id into hosts.workers[].orcaRepoId"}; the Orca skills load their guide from the binary (\`${ORCA_BIN} skills get orchestration\`).`,
    c.hosts.frontAgent.kind === "orca-bot" && (() => {
      const known = orcaRunning && !skipOrca ? findBot(c.hosts.frontAgent.bot) : null;
      return `Front agent bot "${c.hosts.frontAgent.bot}"${known?.reachable ? (known.bot ? " (found in `orca bot list`)" : " (NOT in `orca bot list` yet)") : ""}: ${known?.bot ? "" : `create it in Orca first (in the Orca app, or ask another bot to propose it with \`${ORCA_BIN} bot create --offer\`, which runs only in a bot's chat; the owner accepts the card). `}Give its SOUL.md (\`~/.orca/bots/<bot>/SOUL.md\`) the line "For each agentic-factory project, follow ~/front-agent/${c.project.name}/FRONT_BOT.md", then run start (it adds one watch automation for the bot) and doctor.`;
    })(),
    `Start the machine: \`agentic-factory start\` installs the user-level skills${remote ? ` (here and on ${ctl.kind === "remote" ? ctl.name : "the Controller's host"})` : ""}, copies the Front agent bundle to ~/front-agent/${c.project.name} and the Controller bundle to ${ctl.kind === "local" ? "" : `${ctl.name}:`}${c.hosts.controller.controllerDir ?? "~/controller"}, installs the gate, starts the load log and the Controller's session in an Orca terminal. The Front agent runs it for you; \`agentic-factory status\` shows the phase.`,
    c.hosts.frontAgent.preview.enabled && `Preview: clone the repo to ~/Development/${c.project.name}-preview, fill ${c.hosts.frontAgent.preview.envFile}, then load the launchd agent from .factory/front-agent/preview.plist.template (fill the paths) with \`launchctl bootstrap gui/$(id -u) <plist>\`.`,
    c.steering.mode === "github-issues" ? "Create the labels: ready-for-agent, in-progress, needs-human, debt:tests, debt:edge-case, debt:security, debt:load, debt:style (gh label create …)." : "Create your first ticket from docs/tasks/T00-template.md.",
    "Run `agentic-factory doctor` any time to check the setup.",
  ].filter(Boolean);
  say(`\nDone. Your checklist:\n${steps.map((s, i) => ` ${i + 1}. ${s}`).join("\n")}`);
  rl?.close();
}

function templateVars(c) {
  const ctl = c.hosts.workers.find((h) => h.name === c.hosts.controller.host) ?? c.hosts.workers[0];
  const remote = c.hosts.workers.find((h) => h.kind === "remote");
  const projectDir = ctl.projectDir ?? (ctl.kind === "local" ? path.join(ctl.projectsDir, c.project.name) : `${ctl.projectsDir}/${c.project.name}`);
  const orca = c.agents.runner === "orca";
  return {
    // DATE is the adoption day, recorded once in factory.config.json: a later update must not rewrite recorded decisions.
    CONTROLLER_DIR: c.hosts?.controller?.controllerDir ?? "~/controller", PROJECT: c.project.name, HUMAN: c.project.humanName, MAIN: c.project.mainBranch, BRANCH_PREFIX: c.project.branchPrefix ?? "agents/", DATE: c.project.adoptedOn ?? (process.env.FACTORY_TODAY ?? new Date().toISOString().slice(0, 10)),
    ADOPTION_ADR: `ADR-${adoptionAdrNumber()}`,
    ...architectureVars(c),
    HOOKS_DIR: c.hooks?.dir ?? ".githooks",
    HOOKS_PATH: c.hooks?.hooksPath ?? ".githooks",
    PROCESS_DOCS: minimal(c) ? "`docs/process-decisions.md` (the project's own record; create it with the first decision, the handbooks are generated)" : "`docs/coordinator.md` and `docs/dev-workflow.md`",
    PROCESS_READ: minimal(c) ? " Also `docs/process-decisions.md` if it exists: this project's own decisions, which win over the generated handbooks." : "",
    READ_FIRST_EXTRA: minimal(c) ? " The project's own decisions are in `docs/process-decisions.md`, its own rules in `AGENTS.md`, if they exist. They win over this file." : "",
    RETRO_DOCS: minimal(c) ? "`docs/process-decisions.md`, a tracked deviation from a generated file (`agentic-factory deviate <path>`), `CODING_STANDARDS.md` once it deviates, or the project's `AGENTS.md` through an accepted ADR" : "`docs/coordinator.md`, `docs/review-protocol.md`, `CODING_STANDARDS.md`, or `AGENTS.md` through an accepted ADR",
    AGENTS_READ: minimal(c) ? "AGENTS.factory.md, the project's AGENTS.md if it has one" : "AGENTS.md",
    COORDINATOR_UPDATES: minimal(c) ? "`docs/process-decisions.md`" : "this handbook and `docs/dev-workflow.md`",
    WORKFLOW_SYNC: minimal(c) ? "The handbooks are generated: a decision for this project goes into `docs/process-decisions.md`, a changed rule into a deviation (`agentic-factory deviate <path>`)." : "Whenever a rule here, in `AGENTS.md`, `docs/review-protocol.md` or `docs/architect-protocol.md` changes, update it in the same change.",
    RULES_FILE: minimal(c) ? "`AGENTS.factory.md`" : "`AGENTS.md`",
    AGENTS_FACTORY_PROTECTED: minimal(c) ? ", `AGENTS.factory.md`" : "",
    SPEC_STANDARD_NOTE: minimal(c) ? " Binding: AGENTS.factory.md (the factory's rules) and the project's AGENTS.md if it has one. Files generated by the factory are read-only links outside the project's history: read them, never edit them, never force-add them." : "",
    HOOK_ENFORCEMENT: minimal(c) ? `Enforced by the factory hooks installed in this clone (\`.git/hooks\`, by \`agentic-factory start\`)${(c.hooks?.mode ?? "factory") === "merge" ? `; the project's own hooks in \`${c.hooks.dir}\` run first` : ""}. \`pre-push\` checks every update of \`${c.project.mainBranch}\`.` : (c.hooks?.mode ?? "factory") === "own"
      ? `**hooks.mode = own:** this project keeps its own hooks in \`${c.hooks?.dir ?? c.hooks?.ownDir ?? ".githooks"}\`; they, not the factory's, must enforce the commit checks and the review gate on \`${c.project.mainBranch}\`. The factory does not verify them. The project's own \`pre-push\` must implement the rule below for every update of \`${c.project.mainBranch}\`.`
      : `Enforced by the factory hooks in \`${c.hooks?.dir ?? ".githooks"}/\` (\`tools/factory-guardrails.mjs\`)${(c.hooks?.mode ?? "factory") === "merge" ? "; the project's own hooks run first as `<hook>.own` next to them" : ""}. With the hooks armed (\`core.hooksPath=${c.hooks?.hooksPath ?? ".githooks"}\`), \`pre-push\` checks every update of \`${c.project.mainBranch}\`.`,
    VERIFY: c.commands.verify || "the verify command", E2E: c.commands.e2e || "the browser suite", RELEASE: (c.commands.release ?? []).join(" && ") || "the release gates",
    UI_LANGUAGE: c.project.language === "de" ? "German" : "English", LANGUAGE_NAME: c.project.language === "de" ? "German" : "English",
    MAX_ROUNDS: String(c.reviews.maxRounds), SUITE_MAX: String(ctl.capacity?.suiteWorkersMax ?? c.capacity.suiteWorkersMax), READONLY_MAX: String(ctl.capacity?.readOnlyWorkersMax ?? c.capacity.readOnlyWorkersMax),
    UNIT_SLOTS: String(ctl.capacity?.gate?.unitSlots ?? c.capacity.gate.unitSlots), E2E_SLOTS: String(ctl.capacity?.gate?.e2eSlots ?? c.capacity.gate.e2eSlots),
    // hosts.controller.wake, .hung and .restart: defaults as in controller/lib.mjs and docs/orca.md.
    WAKE_IDLE_MINUTES: String(c.hosts.controller.wake?.idleMinutes ?? 30), BUSY_POINTER_MINUTES: String(c.hosts.controller.wake?.busyPointerMinutes ?? 2),
    HUNG_MINUTES: String(c.hosts.controller.hung?.minutes ?? 25), HUNG_RESTART_MINUTES: String(c.hosts.controller.hung?.restartAfterMinutes ?? 15),
    CONTEXT_PERCENT: String(c.hosts.controller.restart?.contextPercent ?? 50), RESTART_GAP_MINUTES: String(c.hosts.controller.restart?.contextGapMinutes ?? 120),
    MODEL_SMALL: c.agents.models.small, MODEL_DEFAULT: c.agents.models.default, MODEL_LARGE: c.agents.models.large,
    AGENT_DEFAULT: c.agents.default, AGENT_FALLBACK: c.agents.fallback.agent, FB_SMALL: c.agents.fallback.models.small, FB_DEFAULT: c.agents.fallback.models.default, FB_LARGE: c.agents.fallback.models.large, QUOTA_THRESHOLD: String(c.agents.fallback.quotaThresholdPercent),
    WAVE_PASSED: String(c.reviews.waveTriggers.passedTasks), WAVE_MINUTES: String(c.reviews.waveTriggers.waitMinutes), FAST_LANE_MAX: String(c.improvement.fastLaneMaxParallel),
    PROJECT_DIR: projectDir, WORKSPACES: `${ctl.workspacesDir}/${c.project.name}/`,
    ORCA_LINE: orca ? ` through Orca (repo id \`${ctl.orcaRepoId || "<set hosts.workers[].orcaRepoId>"}\`${ctl.orcaEnvironment ? `, environment \`${ctl.orcaEnvironment}\`` : ""})` : " with plain terminal workers (runner: terminal)",
    TICKETS_LINE: c.steering.mode === "github-issues" ? `GitHub issues labelled \`${c.steering.readyLabel}\` (\`node steering/issues.mjs ready\`)` : `\`${projectDir}/${c.steering.tasksDir}/*.md\` with a Status line (\`node steering/tasks.mjs list ready\`)`,
    ACK_LINE: orca ? "; the check marks each delivery handled (only an older Orca prints a delivery id to ack with `orca orchestration check --ack <delivery> --json`)" : "; terminal workers append DONE/ESCALATE lines under events/",
    NUDGE_LINE: orca ? "An answer to an escalation does not wake an idle worker. Always also send the text into its terminal with `orca terminal send --terminal <handle> --text \"…\" --enter`." : "Terminal workers cannot be nudged; restart a stalled one in its worktree with a resume spec.",
    STEERING_SCRIPT: c.steering.mode === "github-issues" ? "issues.mjs" : "tasks.mjs",
    PREVIEW_URL: c.hosts.frontAgent.preview.enabled ? `http://localhost:${c.hosts.frontAgent.preview.port}` : "n/a", PREVIEW_PORT: String(c.hosts.frontAgent.preview.port), PREVIEW_CMD: c.hosts.frontAgent.preview.command, PREVIEW_ENV_FILE: c.hosts.frontAgent.preview.envFile ?? "", INSTALL_CMD: c.commands.install ?? "",
    SSH_ALIAS: remote?.ssh ?? "local",
    CONTROLLER_LOCATION: ctl.kind === "local" ? `on this machine (\`${c.hosts.controller.controllerDir ?? "~/controller"}\`)` : `on the server \`${ctl.name}\` (ssh alias \`${ctl.ssh}\`, \`${c.hosts.controller.controllerDir ?? "~/controller"}\`)`,
    STATUS_READ: ctl.kind === "local" ? "a file on this machine" : `on \`${ctl.name}\`: \`ssh ${ctl.ssh} cat ${c.hosts.controller.controllerDir ?? "~/controller"}/status.md\` (on \`${ctl.name}\` itself, where that alias does not resolve: \`cat ${c.hosts.controller.controllerDir ?? "~/controller"}/status.md\`)`,
    FRONT_BOT: c.hosts.frontAgent?.bot || "<bot name>",
    // Where the overall specification and earlier material live: stated once by the project (context.sources), never assumed as a layout.
    CONTEXT_SOURCES: (c.context?.sources ?? []).length ? c.context.sources.map((s) => `   - ${s}`).join("\n")
      : `   - none stated yet: ask ${c.project.humanName ?? "the human"} once where the overall specification and any earlier material (a predecessor project, an earlier system) live, write the answer into \`context.sources\` (a list of paths, links or short descriptions) in \`factory.config.json\`, record it in the process decisions, and run \`update\`. Until then use the project's own documents and the code.`,
    // Empty for the terminal Front agent, so its CONTROLLER.md stays as it was.
    FRONT_BOT_EVENTS: frontKind(c) !== "orca-bot" ? "" : `\n- **With an Orca bot as the Front agent** (\`${c.hosts.frontAgent.bot || "<bot name>"}\`): on the same events, append the same line to \`${c.hosts.controller.controllerDir ?? "~/controller"}/front-events.log\`${ctl.kind === "local"
      ? ` and send it to the bot: \`orca orchestration send --to "bot:${c.hosts.frontAgent.bot || "<bot name>"}" --type question --subject "<KIND>" --body "<the line>"\` for a new "Needs ${c.project.humanName}" item or a block, \`--type status\` for every other event. \`inbox.md\` stays the record of orders.`
      : `. Do not send it to the bot: \`bot:\` only reaches bots on the same machine, and a server cannot send to a client. The bot reads your \`status.md\` over ssh every 5 minutes, so keep "Needs ${c.project.humanName}" and "Problems" there current; it sends orders through \`inbox.md\` and text into your terminal.`} A question the bot can answer from ${c.project.humanName}'s recorded decisions, without ${c.project.humanName}, goes into \`status.md\` under \`## Needs front agent\`.`,
    INBOX_CMD: ctl.kind === "local" ? `\`cat >> ${c.hosts.controller.controllerDir ?? "~/controller"}/inbox.md\`` : `\`ssh ${ctl.ssh} 'cat >> ${c.hosts.controller.controllerDir ?? "~/controller"}/inbox.md'\` (on \`${ctl.name}\` itself: \`cat >> ${c.hosts.controller.controllerDir ?? "~/controller"}/inbox.md\`)`,
    PREVIEW_PLIST: `de.${c.project.name}.preview`, PREVIEW_LABEL: `de.${c.project.name}.preview`, PREVIEW_SCRIPT: `${os.homedir()}/front-agent/${c.project.name}/preview-update.sh`, HOME: os.homedir(),
    FACTORY_CLI: `node ${path.join(ROOT, "bin/agentic-factory.mjs").replace(os.homedir(), "~")}`,
    COMMIT_PATTERN: `mv .env ../.${c.project.name}.env; git add …; git commit …; mv ../.${c.project.name}.env .env`,
    // Project-specific Controller rules live in the project (docs/controller-rules.md) and are rendered into CONTROLLER.md.
    PROJECT_RULES: fs.existsSync("docs/controller-rules.md") ? fs.readFileSync("docs/controller-rules.md", "utf8").trim() : "_None yet. Put project-specific hard rules, data boundaries, known flakes and decision pointers into `docs/controller-rules.md`; `agentic-factory update` renders them here._",
  };
}
// The untracked standard: footprint "minimal" in factory.config.json. Everything a project has not changed lives in the
// clone's .git/factory, never in its history, and reaches each worktree as a link (standard/arm.mjs). A file the project
// tracks at the same path is its deviation and wins, so what is checked in is exactly what is individual.
const minimal = (c) => c?.footprint === "minimal";
const STANDARD_HOOKS = ".git/hooks";
// A project's own record of the work. Tickets, reviews and debt move out with the companion repo, not here.
const trackedInMinimal = (rel) => rel === "docs/debt.md" || /^docs\/adr\/0001-/.test(rel);
const HANDBOOK = /^(docs\/(coordinator|review-protocol|architect-protocol|dev-workflow)\.md|AGENTS\.factory\.md|CODING_STANDARDS\.md)$/;
const PASSED_THROUGH_HOOKS = ["applypatch-msg", "pre-applypatch", "post-applypatch", "prepare-commit-msg", "post-commit", "pre-rebase", "post-merge", "post-rewrite", "pre-auto-gc", "post-index-change", "reference-transaction", "sendemail-validate"];
const GENERATED_HEADER = /^> Generated by agentic-factory[^\n]*\n\n/;
// Every path the standard links into a worktree.
const standardPaths = () => [
  ...walk(path.join(ROOT, "templates")).filter((rel) => !trackedInMinimal(rel) && !/^\.githooks\//.test(rel) && rel !== "tools/factory-guardrails.mjs").map((rel) => (rel === "AGENTS.md" ? "AGENTS.factory.md" : rel)),
  "docs/dev-workflow.md",
  ...walkDirs(path.join(ROOT, "skills")).flatMap((s) => [`.agents/skills/${s}`, `.claude/skills/${s}`]),
];
function renderStandard(c, vars) {
  const out = path.join(cwd, ".factory/standard");
  fs.rmSync(out, { recursive: true, force: true });
  const put = (rel, content, mode) => { const p = path.join(out, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); fs.chmodSync(p, mode); };
  const links = [];
  const generated = (target, content) => { put(`files/${target}`, (HANDBOOK.test(target) ? `> Generated by agentic-factory ${PKG.version}. Read-only, not in this project's history. Project decisions go into \`docs/process-decisions.md\`. To change this file for this project only: \`agentic-factory deviate ${target}\`.\n\n` : "") + (target === "AGENTS.factory.md" ? content : content.replaceAll("`AGENTS.md`", "`AGENTS.factory.md` and the project's `AGENTS.md`, if it has one")), 0o444); links.push({ path: target, target: `files/${target}` }); };
  // A hooks directory that is git's own would make each hook call itself. /dev/null/<hook> never exists. One that reaches git's
  // own through a link is not seen here (and a link can be made later), so each generated hook also checks that it is not itself.
  const own = /^\.git(\/|$)/.test(c.hooks.dir) || path.resolve(cwd, c.hooks.dir) === path.join(gitCommonDir(), "hooks") ? "/dev/null" : c.hooks.dir;
  // The factory's hook also calls the project's tracked one where it is, and finds the guardrails next to itself.
  const hook = (text) => text.replace(/^if \[ -x "\$d\/([a-z-]+)\.own" \]; then "\$d\/[a-z-]+\.own"(.*)$/gm, (line, h, rest) => `${line}\nif [ -x "${own}/${h}" ] && ! [ "${own}/${h}" -ef "$0" ]; then "${own}/${h}"${rest}`).replaceAll("node tools/factory-guardrails.mjs", 'node "$d/factory-guardrails.mjs"');
  // Git only runs what is in the hooks directory, so every other hook a project may have needs a way through.
  for (const h of [...PASSED_THROUGH_HOOKS, ...(fs.existsSync(path.join(own, "push-to-checkout")) ? ["push-to-checkout"] : [])]) put(`hooks/${h}`, `#!/bin/sh
${HOOK_MARKER} (${h}): runs the project's own, if any. Both get the same stdin.
d=$(dirname "$0")
a="$d/${h}.own"; b="${own}/${h}"
[ "$b" -ef "$0" ] && b=/dev/null/${h}   # the project's hooks directory is this one (a link): never call itself
if [ -x "$a" ] && [ -x "$b" ]; then in=$(mktemp); trap 'rm -f "$in"' EXIT; cat > "$in"; "$a" "$@" < "$in" || exit $?; "$b" "$@" < "$in" || exit $?; exit 0; fi
if [ -x "$a" ]; then exec "$a" "$@"; fi
if [ -x "$b" ]; then exec "$b" "$@"; fi
exit 0
`, 0o755);
  for (const rel of walk(path.join(ROOT, "templates"))) {
    if (trackedInMinimal(rel)) continue;
    const text = render(fs.readFileSync(path.join(ROOT, "templates", rel), "utf8"), vars);
    if (/^\.githooks\//.test(rel)) put(`hooks/${path.basename(rel)}`, hook(text), 0o755);
    else if (rel === "tools/factory-guardrails.mjs") put("hooks/factory-guardrails.mjs", text, 0o644);
    else generated(rel === "AGENTS.md" ? "AGENTS.factory.md" : rel, text);
  }
  generated("docs/dev-workflow.md", absolutizeDocLinks(render(fs.readFileSync(path.join(ROOT, "docs", c.project.language === "de" ? "de/workflow.md" : "workflow.md"), "utf8"), vars), c.project.language));
  put("hooks/post-checkout", fs.readFileSync(path.join(ROOT, "standard/post-checkout"), "utf8").replaceAll("{{OWN_HOOKS_DIR}}", own), 0o755);
  put("arm.mjs", fs.readFileSync(path.join(ROOT, "standard/arm.mjs"), "utf8"), 0o644);
  for (const s of walkDirs(path.join(ROOT, "skills"))) {
    fs.cpSync(path.join(ROOT, "skills", s), path.join(out, "skills", s), { recursive: true });
    links.push({ path: `.agents/skills/${s}`, target: `skills/${s}` }, { path: `.claude/skills/${s}`, target: `../../.agents/skills/${s}`, relative: true });
  }
  put("standard.json", JSON.stringify({ factoryVersion: PKG.version, ignores: ["/.factory/", "/.build/", "/.scratch/", ".env", ".env.*", "!.env.example", ...(fs.existsSync("package.json") ? ["node_modules/"] : [])], links }, null, 2) + "\n", 0o644);
}
function installStandardOnRemotes(c) {
  let failed = 0;
  for (const h of hostsOf(c).filter((h) => h.kind === "remote" || h.here)) { const problem = installStandardOn(h, c); if (problem) { failed++; say(`  ${h.name}: ${problem}. Its clone keeps the older standard until this works.${h.here ? "" : selfHint(h, c)}`); } else say(`  ${h.name}: standard installed, hooks armed${h.here ? " (this machine)" : ""}`); }
  return failed;
}
// What git would really run, checked by the same code the wave relies on.
const checkHooks = () => { const arm = path.join(gitCommonDir(), "factory/arm.mjs"); if (!fs.existsSync(arm)) return "the factory's standard is not installed in this clone"; const r = spawnSync("node", [arm, "--check"], { encoding: "utf8" }); return r.status === 0 ? "" : (r.stderr || "the check failed").trim().split("\n").pop(); };
const gitCommonDir = () => fs.realpathSync(sh("git", ["rev-parse", "--git-common-dir"]));
function installStandard() {
  const dest = path.join(gitCommonDir(), "factory"), next = `${dest}.new.${process.pid}`, old = `${dest}.old.${process.pid}`;
  try {
    fs.cpSync(path.join(cwd, ".factory/standard"), next, { recursive: true });
    if (fs.existsSync(dest)) fs.renameSync(dest, old);
    fs.renameSync(next, dest);
    fs.rmSync(old, { recursive: true, force: true });
  } catch (error) {
    fs.rmSync(next, { recursive: true, force: true });
    if (!fs.existsSync(dest) && fs.existsSync(old)) fs.renameSync(old, dest);
    say(`Standard: could not replace it (${error.code ?? error.message}). Is another update or start running here? Run this again.`);
    process.exitCode = 1;
    return false;
  }
  const r = spawnSync("node", [path.join(dest, "arm.mjs"), "--all"], { encoding: "utf8" });
  if (r.status !== 0) { say(`Standard: ${(r.stderr || "arming failed").trim().split("\n").pop()}`); process.exitCode = 1; return false; }
  if (r.stderr.trim()) say(r.stderr.trim());
  say("  standard installed in .git/factory, hooks armed, linked into every worktree of this clone");
  return true;
}
// Another host's clone: same files, armed there. Git hooks there run under the same login shell the workers use.
function installStandardOn(h, c) {
  if (h.here) {
    // This machine: the clone is a directory here. The one this runs in already has the standard (installStandard ran first).
    const dir = cloneDir(h, c);
    if (!fs.existsSync(path.join(dir, ".git"))) return `no clone at ${dir.replace(os.homedir(), "~")}`;
    if (sameRepo(dir)) return "";
    try { fs.cpSync(path.join(cwd, ".factory/standard"), path.join(dir, ".git/factory"), { recursive: true, force: true }); } catch (error) { return `copy failed: ${error.message}`; }
    const arm = spawnSync("node", [".git/factory/arm.mjs", "--all"], { cwd: dir, encoding: "utf8" });
    return arm.status === 0 ? "" : `${(arm.stderr || "arming failed").trim().split("\n").pop().slice(0, 200)}`;
  }
  const dir = h.projectDir ?? `${h.projectsDir}/${c.project.name}`;
  const clone = spawnSync("ssh", [...sshArgsFor(h), `test -d ${dir}/.git`], { encoding: "utf8", timeout: 60000 });
  if (clone.status !== 0) return `no clone at ${dir}, or the host cannot be reached`;
  const copy = spawnSync("rsync", ["-a", "--delete", "-e", `ssh ${sshArgsFor(h).slice(0, -1).map((a) => JSON.stringify(a)).join(" ")}`, ".factory/standard/", `${h.ssh}:${dir}/.git/factory/`], { encoding: "utf8" });
  if (copy.status !== 0) return `copy failed: ${(copy.stderr || "").trim().slice(0, 200)}`;
  const arm = spawnSync("ssh", [...sshArgsFor(h), `bash -lc 'cd ${dir} && node .git/factory/arm.mjs --all'`], { encoding: "utf8" });
  return arm.status === 0 ? "" : `${(arm.stderr || "arming failed").trim().split("\n").pop().slice(0, 200)}`;
}
// Makes a generated file the project's own: a real file at the same path, staged. From then on it wins over the standard.
function deviate() {
  const top = sh("git", ["rev-parse", "--show-toplevel"]);
  if (top) process.chdir(top);
  const c = readConfig(), rel = args[1];
  if (!minimal(c)) { say("deviate needs footprint \"minimal\" in factory.config.json: in this project the standard is tracked, so just edit the file."); process.exit(1); }
  const manifest = path.join(gitCommonDir(), "factory/standard.json");
  if (!fs.existsSync(manifest)) { say("The factory's standard is not installed in this clone. Run `agentic-factory start` first."); process.exit(1); }
  const standard = JSON.parse(fs.readFileSync(manifest, "utf8"));
  if (!standard.links.some((l) => l.path === rel)) { say(`${rel ?? "(no path)"} is not part of the standard. Usage: agentic-factory deviate <path>, for example docs/review-protocol.md`); process.exit(1); }
  const p = path.join(sh("git", ["rev-parse", "--show-toplevel"]), rel);
  if (!fs.existsSync(p)) { say(`${rel} is missing in this worktree. Run \`agentic-factory start\` first.`); process.exit(1); }
  if (!fs.lstatSync(p).isSymbolicLink()) {
    if (sh("git", ["ls-files", "--", rel])) { say(`${rel} already deviates.`); return; }
    // A real file that git does not track: excluded, so nothing shows it, and a merge could overwrite it.
    const forced = spawnSync("git", ["add", "-f", "--", p], { encoding: "utf8" });
    if (forced.status !== 0) { say(`git add failed: ${(forced.stderr || "").trim().slice(0, 200)}`); process.exit(1); }
    say(`${rel} was untracked and is now staged as this project's own. Commit it.`);
    return;
  }
  const real = fs.realpathSync(p);
  fs.unlinkSync(p);
  fs.cpSync(real, p, { recursive: true });
  if (fs.statSync(p).isFile()) { fs.chmodSync(p, 0o644); fs.writeFileSync(p, fs.readFileSync(p, "utf8").replace(GENERATED_HEADER, "")); }
  const added = spawnSync("git", ["add", "-f", "--", p], { encoding: "utf8" });
  if (added.status !== 0) { say(`git add failed: ${(added.stderr || "").trim().slice(0, 200)}`); process.exit(1); }
  say(`${rel} is now this project's own and staged. Change it and commit. Later factory versions no longer update it; \`doctor\` lists it.`);
}
const render = (text, vars) => text.replace(/\{\{([A-Z0-9_]+)\}\}/g, (m, k) => (k in vars ? vars[k] : m));
// Templates that an existing project may already have in its own form: the adoption ADR is skipped when the project
// already has an ADR 0001 (its numbering is its own); the ADR template is skipped when docs/adr/ already exists.
// Hooks in a project that already has some. Three modes, decided once and recorded in factory.config.json → hooks:
//   factory  no own hooks: the factory hooks are written into .githooks/
//   merge    own hooks exist (pre-commit, commit-msg, pre-push, pre-merge-commit; in .githooks/ or in the directory
//            core.hooksPath points to, incl. husky v9's .husky/_ layout): each own hook is kept as <hook>.own in the
//            hooks directory and the factory hook runs it first under set -e; the factory hooks are written INTO that
//            directory and core.hooksPath stays where the project put it (a husky `prepare` script cannot disarm them)
//   own      only on request (init --keep-own-hooks): nothing is written, the project's hooks must enforce the gate
const HOOK_NAMES = ["pre-commit", "commit-msg", "pre-push", "pre-merge-commit"];
// Only the repository's own (--local) core.hooksPath counts, and only when it points inside the worktree: a user-level
// value (dotfiles, a global secret scanner) is never touched or taken over; the local .githooks overrides it.
function hooksSetup() {
  const local = sh("git", ["config", "--local", "core.hooksPath"]);
  const effective = sh("git", ["config", "core.hooksPath"]);
  if (!local && effective) say(`  NOTE: a global core.hooksPath (${effective}) is in effect; init sets the repository's own hooks path and leaves the global hooks untouched.`);
  // Absolute paths inside the worktree are fine and recorded relative to it; paths outside the worktree are not used.
  const real = (f) => { try { return fs.realpathSync(f); } catch { return f; } };
  const abs = local ? real(path.resolve(cwd, local)) : "", realCwd = real(cwd);
  const inside = Boolean(local) && abs.startsWith(realCwd + path.sep);
  if (local && !inside) { say(`  NOTE: core.hooksPath=${local} points outside this repository; it is not used as the hooks directory (the factory uses .githooks) and the hooks there will not run in this repository.`); return { dir: ".githooks", hooksPath: ".githooks", layout: "githooks" }; }
  const p = local ? path.relative(realCwd, abs) : "";
  if (p && /\/_\/?$/.test(p) && fs.existsSync(path.dirname(p))) return { dir: path.dirname(p), hooksPath: p, layout: "husky" };   // husky v9: .husky/_ runs .husky/<hook>
  if (p && p !== ".githooks" && fs.existsSync(p)) return { dir: p, hooksPath: p, layout: "custom" };
  return { dir: ".githooks", hooksPath: ".githooks", layout: "githooks" };
}
// Factory hooks carry a marker line; everything else in the hooks directory is the project's own.
const HOOK_MARKER = "# agentic-factory hook";
const isFactoryHook = (file) => { const t = fs.readFileSync(file, "utf8"); return t.includes(HOOK_MARKER) || t.includes("factory-guardrails"); };
const ownHookFiles = (setup) => HOOK_NAMES.filter((h) => fs.existsSync(path.join(setup.dir, h)) && !isFactoryHook(path.join(setup.dir, h)));
const hookMode = (setup = hooksSetup()) => (flag("--keep-own-hooks") ? "own" : ownHookFiles(setup).length ? "merge" : "factory");
const ownHooksDir = () => hooksSetup().dir;
const ownAdr = () => fs.existsSync("docs/adr") && fs.readdirSync("docs/adr").some((f) => /^(ADR-)?0001[-.]/.test(f) && !f.includes("adopt-agentic-factory"));
// The adoption ADR takes the next free number when the project already numbers its ADRs.
// architecture.mode is the human's choice. A config from before this choice counts as off until the human decides.
function architectureVars(c) {
  if (c.architecture?.mode !== "architect") return {
    ARCHITECTURE_LOOP: "   - **Architecture document:** this project has not chosen one (`architecture.mode` is not `architect`), so there is no baseline and no stewardship. Spec and conformance reviews still run.",
    ARCHITECTURE_PROTOCOL: "## Architecture document\n\nThis project has not chosen a maintained `ARCHITECTURE.md` (`architecture.mode` in `factory.config.json`), so there is no baseline and no stewardship. Spec and conformance reviews still run. To turn it on, set the mode to `architect` and run `agentic-factory update`.",
  };
  return {
    ARCHITECTURE_LOOP: `   - **Architecture baseline:** if \`ARCHITECTURE.md\` is missing on \`origin/${c.project.mainBranch}\`, start one (\`mkspec baseline\`) as the first task when the repo holds code beyond the adoption files, otherwise after the first merged wave. It blocks no feature work. An existing file is checked, never replaced.
   - **Wave merged:** start the stewardship review in the same cycle (\`mkspec steward "<wave title>"\`, \`--readonly\`). Its branch joins the next wave without a Tester, because it changes only documents.
   - **Open points:** when \`ARCHITECTURE.md\` lists points under "Open", name their number in \`status.md\` under "Problems". They are questions for ${c.project.humanName}, not blockers.`,
    ARCHITECTURE_PROTOCOL: `## Keeping ARCHITECTURE.md current

\`ARCHITECTURE.md\` describes the architecture as it is, and every review compares against it. ${c.project.humanName} chose this (\`architecture.mode\`).

- Every level 3 change, and every accepted ADR that changes modules, responsibilities, data flows or interfaces, updates \`ARCHITECTURE.md\` in the same change, citing that ADR. A process ADR does not.
- Conformance fails if a level 3 change does not update it. A level 2 change that makes it wrong is noted as a finding, and stewardship follows it up.
- Stewardship after each wave reports any drift between the document and the code, with file evidence, and records it in \`docs/debt.md\`.
- The document states what the code does. A point without an approved requirement or ADR is marked \`open\`. Code never proves a decision.

## Baseline: creating ARCHITECTURE.md

A Worker Architect creates it from the code: as the first task when the repo already holds code, otherwise after the first merged wave. Every statement carries file evidence.

- Nothing is decided here. What the code does but no requirement or ADR approves goes under "Open". Those points are questions for ${c.project.humanName} and block no feature work.
- An existing \`ARCHITECTURE.md\` is never replaced. The Architect reports where it differs from the code, as a stewardship review does.
- The file is protected, so the commit cites ${`ADR-${adoptionAdrNumber()}`}. It changes only documents, so it joins the next wave without a Tester.
- The first line names the commit last checked. Stewardship moves it when it finds no drift, citing the same ADR.`,
  };
}

const adoptionAdrNumber = () => { if (!fs.existsSync("docs/adr")) return "0001"; const nums = fs.readdirSync("docs/adr").map((f) => /^(?:ADR-)?(\d{4})[-.]/.exec(f)?.[1]).filter(Boolean).map(Number); const existing = fs.readdirSync("docs/adr").find((f) => f.includes("adopt-agentic-factory")); if (existing) return /(\d{4})/.exec(existing)[1]; return String((nums.length ? Math.max(...nums) : 0) + 1).padStart(4, "0"); };
const skipTemplate = (rel, mode = hookMode()) => (/^\.githooks\//.test(rel) || rel === "tools/factory-guardrails.mjs") && mode === "own";
// The adoption ADR template is written under the project's next free number; hook templates go into the hooks directory.
const templateTarget = (rel, hooksDir = ".githooks") => (/^docs\/adr\/0001-adopt-agentic-factory\.md$/.test(rel) ? `docs/adr/${adoptionAdrNumber()}-adopt-agentic-factory.md` : /^\.githooks\//.test(rel) ? `${hooksDir}/${rel.slice(".githooks/".length)}` : rel);
// merge mode: every own hook becomes <dir>/<hook>.own; the factory hook of the same name runs it first under set -e.
// Returns the .own files created (relative paths) so they join the manifest and the adoption commit.
function keepOwnHooks(setup) {
  const kept = [];
  for (const h of ownHookFiles(setup)) {
    const own = path.join(setup.dir, `${h}.own`);
    if (fs.existsSync(own)) continue;
    fs.renameSync(path.join(setup.dir, h), own); fs.chmodSync(own, 0o755); kept.push(own);
  }
  return kept;
}
// The workflow guide copied into a project links to sibling docs that are not copied; point those links at the factory repo.
const FACTORY_DOCS_URL = "https://github.com/bussard76/agentic-factory/blob/main/docs";
const absolutizeDocLinks = (text, lang) => text.replace(/\]\((\.\.\/)?([a-z-]+\.md)(#[^)]*)?\)/g, (m, up, f, hash) => `](${FACTORY_DOCS_URL}/${up || lang === "en" ? "" : "de/"}${f}${hash ?? ""})`);
function commitAdoption(files, branch, adr = "ADR-0001", untrackedStandard = false) {
  const r = spawnSync("git", ["add", "--", ...(untrackedStandard ? [] : [".gitignore", ".factory/manifest.json", ".claude"]), "docs/reviews/.gitkeep", "docs/reports/.gitkeep", "docs/handoffs/.gitkeep", ...files.filter((f) => !f.startsWith(".factory/") && fs.existsSync(f))], { encoding: "utf8" });
  if (r.status !== 0) { say(`  adoption commit not made: git add failed: ${(r.stderr || "").trim().slice(0, 200)}`); return ""; }
  if (spawnSync("git", ["diff", "--cached", "--quiet"]).status === 0) return "";
  // Hooks may already be armed (a repo with its own hooks, or core.hooksPath set earlier): this one commit and push
  // run without them, because the review gate they install would reject the very commit that installs it.
  const c = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", `Adopt agentic-factory (${adr})`], { encoding: "utf8" });
  if (c.status !== 0) { say(`  adoption commit failed: ${(c.stderr || c.stdout).trim().slice(0, 200)}`); return ""; }
  const p = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "push", "-q", "-u", "origin", branch], { encoding: "utf8" });
  if (p.status !== 0) { say(`  adoption commit created locally; push failed: ${(p.stderr || "").trim().slice(0, 200)}`); process.exitCode = 1; return "this branch (not pushed)"; }
  say(`  commit Adopt agentic-factory (${adr}), pushed to origin/${branch}`);
  return `origin/${branch}`;
}
function walk(dir, base = dir) { return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name))])); }
// The bundles are regenerated by `update` and copied to their hosts by hand; they do not belong in the project's history.
// node_modules/ is ignored for Node projects because the hooks' lint/typecheck may install on first use.
const IGNORES = (node) => [".factory/new/", ".factory/controller/", ".factory/front-agent/", ".factory/server/", ".build/", ".env", ".env.*", "!.env.example", ".scratch/", ...(node ? ["node_modules/"] : [])];
function appendGitignore(lines) { const p = ".gitignore"; const cur = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : ""; const add = lines.filter((l) => !cur.split("\n").includes(l)); if (add.length) fs.writeFileSync(p, cur + (cur.endsWith("\n") || !cur ? "" : "\n") + add.join("\n") + "\n"); }

// The Controller's handbook of this project (the copy `update` kept or wrote, which `start` installs): one loud line when it calls
// cleanup without --apply. A copy changed locally stays on update, so scripts and handbook can disagree without anyone seeing.
// `text` is the handbook that is actually in use: the one in the Controller directory (kept there when the project changed it), or the
// bundle's, which is what start installs where nothing was changed.
function warnCleanupTrap(where = ".factory/controller/CONTROLLER.md", text) {
  const f = ".factory/controller/CONTROLLER.md";
  const body = text ?? (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : undefined);
  if (body === undefined) return;   // no handbook at all; an empty one is a handbook that mentions nothing
  const calls = cleanupCallsWithoutApply(body);
  if (calls.length) say(`\nWARNING: ${where} calls cleanup without --apply (\`${calls[0]}\`): ${CLEANUP_TRAP}.`);
  const missing = handbookMissing(body);
  if (missing.length) say(`\nWARNING: ${where} does not mention ${missing.join(" and ")}: ${HANDBOOK_NOTE}.`);
}

// --- bundles at their destinations --------------------------------------------------------------------
// The Controller directory, the Front agent's directory and the gate on other hosts get the bundles' files; a file the project changed
// there is kept (bin/placement.mjs has the rule). update looks and says; start places.
// The manifest as the destinations are judged by it: its files, the hashes `update` replaced (previous) and, for an installation that
// predates both the record and `previous`, the hashes the committed manifest held in its last 20 versions (what an older update wrote).
let manifestCache;
const manifestNow = () => {
  if (manifestCache) return manifestCache;
  let m; try { m = JSON.parse(fs.readFileSync(".factory/manifest.json", "utf8")); } catch { m = { files: {} }; }
  const previous = Object.fromEntries(Object.entries(m.previous ?? {}).map(([k, v]) => [k, [...v]]));
  for (const sha of sh("git", ["log", "-n", "20", "--format=%H", "--", ".factory/manifest.json"]).split("\n").filter(Boolean)) {
    try { for (const [k, v] of Object.entries(JSON.parse(sh("git", ["show", `${sha}:.factory/manifest.json`])).files ?? {})) if (typeof v === "string" && v !== "user") (previous[k] ??= []).push(v); } catch { /* an unreadable version tells nothing */ }
  }
  return (manifestCache = { ...m, previous });
};
const quoteSh = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const bundleFiles = (bundle, only) => new Map(walk(bundle).filter((rel) => !only || only.includes(rel)).sort().map((rel) => [rel, fs.readFileSync(path.join(bundle, rel))]));
const rsyncShell = (h) => `ssh ${sshArgsFor(h).slice(0, -1).map((a) => JSON.stringify(a)).join(" ")}`;
// What a destination holds (placement.probeSource, run by node there); null when the host did not answer or answered nonsense.
function probeDest(host, dir, rels, read = []) {
  const src = probeSource(rels, read);
  const r = host.kind === "local"
    ? spawnSync(process.execPath, ["--input-type=module", "-", dir], { input: src, encoding: "utf8", timeout: 30000 })
    : spawnSync("ssh", [...sshArgsFor(host), `bash -lc 'node --input-type=module - "$0"' ${quoteSh(dir)}`], { input: src, encoding: "utf8", timeout: 30000 });
  try { const p = JSON.parse(String(r.stdout ?? "").trim().split("\n").pop()); return p?.files ? p : null; } catch { return null; }
}
// Looks at a destination and, with `apply`, installs the bundle there (the rule in bin/placement.mjs): code always, as one set; the files people
// edit only where nothing says the project changed them. Copies that are replaced without being a known template version are saved first.
// Returns the plan, or { unreachable: true }; the plan has `error` when something failed (and then the record is not written).
const backupDate = () => new Date().toISOString().slice(0, 10);
function placeBundle({ host, dir, bundle, only, apply, read = [] }) {
  const files = bundleFiles(bundle, only);
  const execs = new Set([...files.keys()].filter((rel) => fs.statSync(path.join(bundle, rel)).mode & 0o100));
  const probe = probeDest(host, dir, [...files.keys()], read);
  if (!probe) return { unreachable: true };
  const plan = { ...planPlacement({ files, execs, probe, manifest: manifestNow(), bundle }), texts: probe.texts, files, dirExists: probe.dirExists, bundleDir: bundle };
  plan.missing = plan.kept.some((k) => isConfig(k.rel)) ? missingKeys(bundle, probe.texts?.["factory.config.json"] ?? "") : [];
  if (apply && plan.missing.length) { plan.error = `the config there lacks ${plan.missing.join(", ")}, which the scripts cannot run without`; return plan; }
  const date = backupDate();
  if (!apply) { plan.backedUp = plan.backups.map((b) => ({ ...b, name: `${b.rel}.backup-${date}` })); return plan; }
  const run = (script) => (host.kind === "local" ? spawnSync("sh", ["-c", script], { encoding: "utf8" }) : spawnSync("ssh", [...sshArgsFor(host), script], { encoding: "utf8" }));
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "af-place-")), fresh = fs.mkdtempSync(path.join(os.tmpdir(), "af-place-"));
  const copyOut = (from) => {
    if (host.kind === "local") { copyTreeAtomic(from, expandHome(dir)); return ""; }
    fs.chmodSync(from, probe.mode ?? 0o755);   // rsync -a gives the destination directory the source's mode, and a temporary one is 0700
    const r = spawnSync("rsync", ["-a", "-e", rsyncShell(host), `${from}/`, `${host.ssh}:${dir}/`], { encoding: "utf8" });
    return r.status === 0 ? "" : (r.stderr || "rsync failed").trim().slice(0, 200);
  };
  try {
    // 1. Save what is about to be replaced and is not a known template version (a numbered name when the day's name is taken).
    plan.backedUp = [];
    if (plan.backups.length) {
      const list = plan.backups.map((b) => quoteSh(b.rel)).join(" ");
      const r = run(`cd "${dir.replace(/^~(?=\/|$)/, "$HOME")}" && for f in ${list}; do n="$f.backup-${date}"; i=2; while [ -e "$n" ]; do n="$f.backup-${date}-$i"; i=$((i+1)); done; cp -p "$f" "$n" && printf '%s\\t%s\\n' "$f" "$n" || exit 1; done`);
      if (r.status !== 0) { plan.error = `could not save the copies that are about to be replaced (${(r.stderr || "").trim().slice(0, 150)}); nothing was installed`; return plan; }
      const names = Object.fromEntries(String(r.stdout).trim().split("\n").map((l) => l.split("\t")));
      plan.backedUp = plan.backups.map((b) => ({ ...b, name: names[b.rel] ?? `${b.rel}.backup-${date}` }));
    }
    // 2. The files, then a look at what is there now, and only then the record: it must never say "installed" for a file that is not.
    const put = (root, rel, bytes, mode) => { const to = path.join(root, rel); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, bytes, { mode }); };
    // What the other scripts import goes first, so that a heartbeat that runs during the copy finds it: ticket.mjs (lib.mjs
    // imports it) and every file that is not there yet (a script may import it in its new version).
    const first = plan.install.filter((rel) => rel === "ticket.mjs" || (probe.files[rel] ?? null) === null);
    for (const rel of plan.install) put(first.includes(rel) ? fresh : stage, rel, files.get(rel), fs.statSync(path.join(bundle, rel)).mode & 0o777);
    for (const k of plan.kept) put(stage, `${k.rel}.new`, files.get(k.rel), 0o644);
    plan.copying = true;   // from here on a failure can leave new files there
    plan.error = (first.length ? copyOut(fresh) : "") || copyOut(stage);
    if (plan.error) return plan;
    const after = probeDest(host, dir, [...files.keys()], []);
    const stale = [...files.keys()].filter((rel) => !isEditable(bundle, rel) && (after?.files?.[rel] ?? null) !== hash16(files.get(rel)));
    if (!after || stale.length) { plan.error = !after ? "the directory could not be read again after the copy" : `after the copy ${stale.length} script file(s) are still not the new version (${stale.slice(0, 4).join(", ")}${stale.length > 4 ? ", …" : ""})`; return plan; }
    const last = fs.mkdtempSync(path.join(os.tmpdir(), "af-place-"));
    try { put(last, RECORD, JSON.stringify({ factoryVersion: PKG.version, files: plan.record }, null, 2) + "\n", 0o644); plan.error = copyOut(last); } finally { fs.rmSync(last, { recursive: true, force: true }); }
  } catch (error) { plan.error = error.message; }
  finally { for (const d of [stage, fresh]) fs.rmSync(d, { recursive: true, force: true }); }
  return plan;
}
const placeWhere = (host, dir) => (host.kind === "local" ? dir : `${host.name}:${dir}`);
// What a placement that failed left behind.
const placeFailed = (plan) => (plan.copying ? "Some or all files there may already be the new version: fix the cause and run start again." : "No file of the new version was copied: fix the cause and run start again.");
// A kept config that lacks a key the scripts read without a default cannot run them: say which, and stop before anything runs with it.
function stopIfBroken(plan, host, dir) {
  if (!plan?.missing?.length) return;
  const at = placeWhere(host, dir);
  say(`\nSTOPPED: ${at}/factory.config.json has no ${plan.missing.join(", ")}, which the scripts cannot run without. It was not replaced. Nothing was installed in that directory, and start stops here: what it did before this step stays. Add the key (the project's copy is ${plan.bundleDir}/factory.config.json in the project), or take the project's copy: cp ${plan.bundleDir}/factory.config.json ${at.replace(/^[^:]*:/, "")}/factory.config.json`);
  process.exit(1);
}
// The lines for what was kept and what was replaced with a copy saved. beside: start did it (the new version lies beside the kept file, the copies
// exist); otherwise update says what start will do.
function sayKept(plan, host, dir, beside) {
  const at = placeWhere(host, dir), here = at.replace(/^[^:]*:/, "");
  const diffOf = (rel, oldText) => { try { return diffKeys(JSON.parse(oldText ?? "{}"), JSON.parse(plan.files.get(rel).toString("utf8"))); } catch { return []; } };
  const keys = (diff) => diff.map((d) => `\n           ${d.key} (there ${d.here}, project ${d.bundle})`).join("");
  for (const k of plan.kept) {
    // start puts the new version where update would have, unless update already did: there it may be the template's, and this file the project's own.
    if (beside) {
      const n = path.join(cwd, ".factory/new", plan.bundleDir, k.rel), pure = manifestNow().files?.[`${plan.bundleDir}/${k.rel}`] === hash(plan.files.get(k.rel).toString("utf8"));
      if (pure || !fs.existsSync(n)) { fs.mkdirSync(path.dirname(n), { recursive: true }); fs.writeFileSync(n, plan.files.get(k.rel)); }
    }
    if (k.rel !== "factory.config.json") { say(`  keep   ${at}/${k.rel} (changed there since the template installed it)${beside ? ` → new version beside it: ${at}/${k.rel}.new` : ""}; also in .factory/new/${plan.bundleDir}/${k.rel}`); continue; }
    // The Controller's own config is whole its own: tuned there (models, caps, calibration), so it is neither replaced nor merged.
    const diff = diffOf(k.rel, plan.texts["factory.config.json"]);
    say(`  keep   ${at}/factory.config.json (it differs from the project's copy, so it stays as it is: a config is never replaced once it differs, and nothing is merged)${diff.length ? `. It differs from the project's in these ${diff.length} keys:${keys(diff)}` : ""}`);
    say(`         To use the project's copy instead: cp ${here}/factory.config.json.new ${here}/factory.config.json${host.kind === "local" ? "" : ` (on ${host.name})`}${beside ? "" : "; start writes it beside the kept file"}`);
  }
  const done = beside ? plan.backedUp : plan.backups.map((b) => ({ ...b, name: `${b.rel}.backup-${backupDate()}` }));
  const docs = done.filter((b) => b.editable), code = done.filter((b) => !b.editable);
  if (docs.length) {
    say(`\nWARNING: ${at}: ${docs.map((b) => b.rel).join(", ")} ${beside ? (docs.length > 1 ? "were" : "was") : "will be"} replaced by the new version, because nothing says whether the project changed ${docs.length > 1 ? "them" : "it"}: ${docs.length > 1 ? "they match" : "it matches"} no version the template installed before and there is no record of what it installed here. The copy ${beside ? "is" : "will be"} saved beside it (${docs.map((b) => b.name).join(", ")}). If ${docs.length > 1 ? "they were" : "it was"} edited, carry the changes over from the copy; if not, this is simply up to date and the copy can go.`);
    for (const b of docs.filter((b) => b.rel === "factory.config.json")) { const diff = diffOf(b.rel, plan.texts["factory.config.json"]); if (diff.length) say(`         ${b.rel} differed from the project's in these ${diff.length} keys:${keys(diff)}`); }
  }
  // start verified the copy before it got here: say that the installation is one version.
  if (beside) say(`  ${at}: all ${[...plan.files.keys()].filter((rel) => !isEditable(plan.bundleDir, rel)).length} script/code files are the new version (factory ${PKG.version}), checked after the copy${plan.kept.length ? `; kept as the project's own: ${plan.kept.map((k) => k.rel).join(", ")}` : ""}`);
  if (code.length) say(`\nNOTE: ${at}: ${code.length} script/code file(s) ${beside ? "were" : "will be"} replaced by the new version (code is always installed as one set; no installation runs two versions) and ${code.length > 1 ? "were" : "was"} not a version the template installed before. The copies ${beside ? "are" : "will be"} saved beside them:\n${code.map((b) => `  ${b.rel} → ${b.name}`).join("\n")}`);
}
const destinations = (c) => {
  const host = controllerHost(c) ?? { kind: "local", name: "local" }, dir = c.hosts.controller.controllerDir ?? "~/controller";
  return [
    { label: "Controller directory", host, dir, bundle: ".factory/controller" },
    { label: "Front agent directory", host: { kind: "local", name: "local" }, dir: `~/front-agent/${c.project.name}`, bundle: ".factory/front-agent" },
  ];
};
// update: looks at the destinations, offers the new version of a file changed there in .factory/new, and checks the handbook in use.
// Returns how many files it kept and whether it saw the Controller's handbook.
function reportDestinations(c, offered) {
  let kept = 0, sawHandbook = false;
  for (const d of destinations(c)) {
    const plan = placeBundle({ ...d, apply: false, read: ["CONTROLLER.md", "factory.config.json"] });
    if (plan.unreachable) { say(`  ${d.label} on ${d.host.name}: not looked at (the host did not answer), so a file changed there is not noticed now; start looks again`); continue; }
    let owner; try { owner = JSON.parse(plan.texts["factory.config.json"] ?? "{}").project?.name; } catch { /* no owner to compare */ }
    if (owner && owner !== c.project.name) continue;   // another project's Controller directory: start refuses it, update has nothing to say
    plan.bundleDir = d.bundle;
    sayKept(plan, d.host, d.dir, false);
    for (const k of plan.kept) {
      const target = path.join(cwd, ".factory/new", d.bundle, k.rel);
      if (!offered.has(`${d.bundle}/${k.rel}`)) { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, plan.files.get(k.rel)); }
      kept++;
    }
    if (d.bundle === ".factory/controller" && plan.files.has("CONTROLLER.md")) {
      sawHandbook = true;
      // The handbook in use is the one in the Controller directory; where none is installed yet, the bundle's is what start will install.
      // A kept one is named by where it lies; any other is replaced by the bundle's at start, so the bundle's is what is checked.
      if (plan.kept.some((k) => k.rel === "CONTROLLER.md")) warnCleanupTrap(`${placeWhere(d.host, d.dir)}/CONTROLLER.md`, plan.texts["CONTROLLER.md"]);
      else sawHandbook = false;
    }
  }
  return { kept, sawHandbook };
}
// --- update ----------------------------------------------------------------------------------------
async function update() {
  if (!fs.existsSync("factory.config.json")) { say("No factory.config.json here. Run init first."); process.exit(1); }
  say(`Re-rendering templates and bundles from factory ${PKG.version}; files you changed locally are kept and the new version lands in .factory/new/.`);
  process.argv.push("--yes"); args.push("--yes");
  await initNonInteractiveRefresh();
}
async function initNonInteractiveRefresh() {
  const rawConfig = fs.readFileSync("factory.config.json", "utf8");
  const c = JSON.parse(rawConfig), configBefore = structuredClone(c);
  // Projects adopted before adoptedOn existed: derive the adoption day once (first commit of the manifest, else the
  // adoption ADR's Date line, else today) and persist it, so the recorded decision dates stop following the clock.
  if (!c.project.adoptedOn) {
    const fromGit = sh("git", ["log", "--diff-filter=A", "--format=%as", "-1", "--", ".factory/manifest.json"]);
    const adrFile = fs.existsSync("docs/adr") ? fs.readdirSync("docs/adr").find((f) => f.includes("adopt-agentic-factory")) : null;
    const fromAdr = adrFile ? /^Date:\s*(\d{4}-\d{2}-\d{2})/m.exec(fs.readFileSync(path.join("docs/adr", adrFile), "utf8"))?.[1] : null;
    c.project.adoptedOn = fromGit || fromAdr || process.env.FACTORY_TODAY || new Date().toISOString().slice(0, 10);
    say(`  recorded project.adoptedOn = ${c.project.adoptedOn} in factory.config.json (decision dates stay fixed)`);
  }
  // hooks: keep a recorded mode; fill in the directory and hooksPath for configs written by an older factory.
  const setup = hooksSetup();
  c.hooks = { mode: c.hooks?.mode ?? hookMode(setup), dir: c.hooks?.dir ?? c.hooks?.ownDir ?? setup.dir, hooksPath: c.hooks?.hooksPath ?? (c.hooks?.mode === "own" ? setup.hooksPath : c.hooks?.ownDir ?? setup.hooksPath), layout: c.hooks?.layout ?? setup.layout };
  // The tracked config is the project's file, and its formatter's too: only the values that change are changed, in the text it has
  // (indentation, key order, short arrays on one line, the trailing newline stay), and nothing is written when nothing changes.
  const patchedConfig = patchJson(rawConfig, configBefore, c);
  if (patchedConfig !== rawConfig) fs.writeFileSync("factory.config.json", patchedConfig);
  const vars = templateVars(c);
  const manifest = JSON.parse(fs.existsSync(".factory/manifest.json") ? fs.readFileSync(".factory/manifest.json", "utf8") : '{"files":{}}');
  let written = 0, kept = 0;
  const offered = new Set();   // bundle files whose new version this run already put in .factory/new
  const write = (rel, content, mode) => {
    const target = path.join(cwd, rel);
    if (fs.existsSync(target)) {
      const current = fs.readFileSync(target, "utf8");
      if (current === content) return;
      // Unknown to the manifest, or changed since we generated it: user-owned, keep it.
      if (!manifest.files[rel] || manifest.files[rel] !== hash(current)) { kept++; offered.add(rel); fs.mkdirSync(path.dirname(path.join(cwd, ".factory/new", rel)), { recursive: true }); fs.writeFileSync(path.join(cwd, ".factory/new", rel), content); say(`  keep   ${rel} (user-owned) → new version in .factory/new/${rel}`); return; }
    }
    // The hash this replaces is what the template installed at the destinations (start) until now: kept, so that a destination
    // that still holds it is known to be unchanged (bin/placement.mjs).
    const old = manifest.files[rel];
    if (old && old !== "user" && old !== hash(content) && /^\.factory\/(controller|front-agent)\//.test(rel)) manifest.previous = { ...manifest.previous, [rel]: [old, ...(manifest.previous?.[rel] ?? []).filter((h) => h !== old)].slice(0, 5) };
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content); if (mode) fs.chmodSync(target, mode); manifest.files[rel] = hash(content); written++; say(`  update ${rel}`);
  };
  const mode = c.hooks.mode, hdir = c.hooks.dir;
  if (mode === "merge" && !minimal(c)) {
    // A project merged by an older factory still has the appended lines in pre-commit: split the own part out and let
    // the template replace the file (the appended file was a factory product, so it joins the manifest).
    const pc = path.join(hdir, "pre-commit");
    if (fs.existsSync(pc) && fs.readFileSync(pc, "utf8").includes("# agentic-factory guardrails") && !fs.existsSync(`${pc}.own`)) {
      const cur = fs.readFileSync(pc, "utf8"); const own = cur.split("\n# agentic-factory guardrails")[0].replace(/\s*$/, "\n");
      fs.writeFileSync(`${pc}.own`, own); fs.chmodSync(`${pc}.own`, 0o755); manifest.files[pc] = hash(cur); manifest.files[`${pc}.own`] = hash(own); say(`  keep   ${pc}.own (the project's own pre-commit, split out)`);
    }
    // Own hooks that appeared since (or were never merged): keep them as .own so the templates can take their place.
    for (const own of keepOwnHooks({ dir: hdir })) { manifest.files[own] = hash(fs.readFileSync(own, "utf8")); say(`  keep   ${own} (the project's own hook)`); }
  }
  if (minimal(c)) renderStandard(c, vars);
  else {
    for (const rel of walk(path.join(ROOT, "templates"))) if (!skipTemplate(rel, mode)) write(templateTarget(rel, hdir), render(fs.readFileSync(path.join(ROOT, "templates", rel), "utf8"), vars), /\.githooks\/|tools\//.test(rel) ? 0o755 : undefined);
    write("docs/dev-workflow.md", absolutizeDocLinks(render(fs.readFileSync(path.join(ROOT, "docs", c.project.language === "de" ? "de/workflow.md" : "workflow.md"), "utf8"), vars), c.project.language));
    for (const rel of walk(path.join(ROOT, "skills"))) write(path.join(".agents/skills", rel), fs.readFileSync(path.join(ROOT, "skills", rel), "utf8"));
  }
  for (const rel of walk(path.join(ROOT, "controller"))) write(path.join(".factory/controller", rel), render(fs.readFileSync(path.join(ROOT, "controller", rel), "utf8"), vars), /gate$|\.sh$/.test(rel) ? 0o755 : undefined);
  write(".factory/controller/factory.config.json", JSON.stringify(c, null, 2) + "\n");
  for (const s of USER_SKILLS) for (const rel of walk(path.join(ROOT, "skills", s))) write(path.join(".factory/controller/skills", s, rel), fs.readFileSync(path.join(ROOT, "skills", s, rel), "utf8"));
  for (const rel of walk(path.join(ROOT, "front-agent"))) write(path.join(".factory/front-agent", rel), render(fs.readFileSync(path.join(ROOT, "front-agent", rel), "utf8"), vars), /\.sh$/.test(rel) ? 0o755 : undefined);
  write(".factory/front-agent/factory.config.json", JSON.stringify(c, null, 2) + "\n");
  for (const rel of walk(path.join(ROOT, "server"))) write(path.join(".factory/server", rel), fs.readFileSync(path.join(ROOT, "server", rel), "utf8"), /\.sh$/.test(rel) ? 0o755 : undefined);
  manifest.factoryVersion = PKG.version;
  fs.writeFileSync(".factory/manifest.json", JSON.stringify(manifest, null, 2) + "\n");
  if (minimal(c)) { installStandard(); if (installStandardOnRemotes(c)) process.exitCode = 1; }
  else appendGitignore(IGNORES(fs.existsSync("package.json")));   // projects initialised by an older factory get the current ignore list
  // Every checkout of an adopted project (a fresh clone, the server checkout the waves push from) must arm the hooks:
  // core.hooksPath is per clone, not committed. own mode keeps its own setting.
  if (!minimal(c) && mode !== "own" && fs.existsSync(path.join(hdir, "pre-commit"))) sh("git", ["config", "core.hooksPath", c.hooks.hooksPath]);
  // Files the project changed where the template put them (the Controller directory, the Front agent's): offered like the ones changed here.
  laptopNote(c);
  const dest = reportDestinations(c, offered);
  kept += dest.kept;
  say(`${written} updated, ${kept} kept (locally changed). Review .factory/new/ and merge what you want.`);
  if (!dest.sawHandbook) warnCleanupTrap();
}

// --- doctor ----------------------------------------------------------------------------------------
/** The open tickets by status and, for the "sharpen the ticket" step (docs/workflow.md), those that wait for the human's answer (needs-info) and those marked
 *  ready that are not ready to code (form only, as controller/ticket.mjs reads it). In issues mode the labels are the status, ranked as steering/issues.mjs
 *  ranks them (needs-info, then in progress, then ready), after needs-human. */
function readTickets(c) {
  const tickets = { total: 0, byStatus: {}, waitingForYou: [], notReadyToCode: [] }, needsHuman = [];
  const add = (id, st, text, ready) => {
    tickets.total++; tickets.byStatus[st] = (tickets.byStatus[st] ?? 0) + 1;
    if (st === "needs-info") tickets.waitingForYou.push(id);
    if (st === ready) { const missing = readyProblems(text, { status: "ready" }); if (missing.length) tickets.notReadyToCode.push({ id, missing }); }
  };
  if (c.steering?.mode === "github-issues") {
    const ready = c.steering.readyLabel ?? "ready-for-agent";
    const ranked = ["needs-info", c.steering.inProgressLabel ?? "in-progress", ready, "needs-triage", "ready-for-human", "blocked"];
    const out = has("gh") ? sh("gh", ["issue", "list", "--state", "open", "--limit", "200", "--json", "number,title,labels,body"], { timeout: 15000 }) : "";
    if (!out) tickets.unavailable = "gh not available or not logged in";
    else for (const i of JSON.parse(out)) {
      const labels = i.labels.map((l) => l.name), human = labels.includes("needs-human");
      add(`#${i.number}`, human ? "needs-human" : ranked.find((n) => labels.includes(n)) ?? "open", i.body ?? "", ready);
      if (human) needsHuman.push(`Issue #${i.number}: ${i.title}`);
    }
  } else {
    const dir = c.steering?.tasksDir ?? "docs/tasks";
    if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir).filter((f) => /^T\d+.*\.md$/.test(f) && !/^T00-/.test(f))) {
      const text = fs.readFileSync(path.join(dir, f), "utf8");
      add(/^T\d+/.exec(f)[0], statusOf(text) || "unknown", text, "ready");
    }
  }
  return { tickets, needsHuman };
}
/** The steering.readyCheck the Controller runs on: its own config's. `start` keeps a tuned copy (bin/placement.mjs), so a later change of the
 *  project's setting may not be in it. Where there is no config of this project's there, the project's (start installs that one). null when
 *  the copy could not be read: the host did not answer, or it is not valid JSON. */
function controllerReadyMode(c) {
  const out = onController(controllerHost(c) ?? { kind: "local", name: "local" }, `f="${heartbeatDir(c).replace(/^~(?=\/|$)/, "$HOME")}/factory.config.json"; if [ -e "$f" ]; then cat "$f"; else echo @@absent; fi`);
  if (out.status !== 0) return null;
  if (String(out.stdout).trim() === "@@absent") return readyMode(c);
  try { const own = JSON.parse(out.stdout); return readyMode(own.project?.name === c.project.name ? own : c); } catch { return null; }
}
/** What doctor and the status hint say about tickets marked ready that are not ready to code, with what to do about it in this project's setting.
 *  `runs` is the Controller's mode (controllerReadyMode). */
function notReadyText(c, list, runs) {
  const named = list.slice(0, 20).map((t) => `${t.id}: ${t.missing.join(", ")}`).join("; ") + (list.length > 20 ? `; and ${list.length - 20} more` : "");
  const says = readyMode(c);
  return `${list.length} ticket${list.length > 1 ? "s are" : " is"} marked ready but not ready to code (${named}): sharpen ${list.length > 1 ? "them" : "it"} (assess, write the result into the ticket). `
    + (runs === null ? `Which steering.readyCheck the Controller runs on is not known: its factory.config.json was not read (the host did not answer, or the file is not valid JSON). The project's says ${says}`
      : runs !== says ?`steering.readyCheck is ${says} in the project, but ${runs} in the Controller's own factory.config.json, so the Controller ${runs === "warn" ? "still takes them" : "does not take them"}: run start; a config tuned there is kept by start, so change it there too`
      : runs === "warn" ? "steering.readyCheck is warn, so the Controller still takes them; once they are sharpened, set it to enforce in factory.config.json, then run update and start" : "The Controller does not take them (steering.readyCheck is enforce)");
}

function doctor() {
  let fail = 0;
  const ok = (m) => say(`OK      ${m}`), bad = (m) => { say(`MISSING ${m}`); fail++; }, info = (m) => say(`info    ${m}`);
  const major = Number(process.versions.node.split(".")[0]); major >= 22 ? ok(`node ${process.versions.node}`) : bad(`node >= 22 (have ${process.versions.node})`);
  if (!fs.existsSync("factory.config.json")) { bad("factory.config.json (run init)"); process.exit(1); }
  const c = JSON.parse(fs.readFileSync("factory.config.json", "utf8")); ok(`factory.config.json (project ${c.project.name})`);
  // The version that is installed is the one running this; the config records the one that wrote it, and update does not change that.
  ok(`factory ${PKG.version} installed (${path.join(ROOT, "bin/agentic-factory.mjs").replace(os.homedir(), "~")})`);
  if (c.factoryVersion && c.factoryVersion !== PKG.version) info(`factory.config.json records factory ${c.factoryVersion} (the version that wrote it; update leaves it as it is), this is ${PKG.version}`);
  { const rendered = (() => { try { return JSON.parse(fs.readFileSync(".factory/manifest.json", "utf8")).factoryVersion; } catch { return undefined; } })(); if (rendered && rendered !== PKG.version) info(`this project's files were last rendered by factory ${rendered}, this is ${PKG.version}: run update`); }
  laptopNote(c);
  if (minimal(c)) doctorStandard(ok, bad, info);
  else doctorTracked(c, ok, bad, info);
  // The "sharpen the ticket" step: tickets marked ready that are not ready to code (with warn they are still taken, so say it where the human looks).
  const { tickets } = readTickets(c);
  if (tickets.notReadyToCode.length) info(notReadyText(c, tickets.notReadyToCode, controllerReadyMode(c)));
  if (tickets.unavailable) info(`tickets not checked for being ready to code: ${tickets.unavailable}`);
  if (watchRequired(c) && readWatchProblem(c)) info(`status watch cannot reach the terminal: ${readWatchProblem(c)}`);
  // Under WSL the cron service does not always run, and then the schedule is there but nothing happens.
  if (watchRequired(c)) statusWatchRuns(c) ? ok("status watch running") : info(`status watch not running: without it, finished work and open questions do not reach the Front agent. Run start${/microsoft/i.test(os.release()) ? "; under WSL also check the cron service (sudo service cron start)" : ""}`);
  if (heartbeatOn(c)) {
    const hb = heartbeatStatus(c);
    if (hb.unknown) info("heartbeat: the Controller's host did not answer, so it is not known whether it is scheduled");
    else if (hb.scheduled && hb.problem) bad(`heartbeat scheduled (${hb.scheduled}), but ${hb.problem}`);
    else if (hb.scheduled) ok(`heartbeat scheduled (${hb.scheduled}${hb.scheduled === "external" ? ", by the host's own scheduler" : ""}); ${hb.lastOkAt ? `ran fine at ${hb.lastOkAt} (${hb.lastOkMin} min ago)` : hb.state === "not-yet" ? "not run yet (installed a moment ago)" : "ran, but no record that a run got through yet"}`);
    // Before the first start there is nothing to schedule yet: not a defect, like the Controller's status.md.
    else if (!hb.installed) info("heartbeat not scheduled yet (the Controller is not started: run start)");
    else bad("heartbeat not scheduled: nothing wakes the Controller from outside, so finished workers wait for a person (run start; if that fails it says why)");
  }
  { const rl = restartLeftoverStatus(c); if (rl.problem) bad(`restart: ${rl.problem}`); }
  { const hb = handbookStatus(c); if (hb.problem) bad(`handbook: ${hb.problem}`); else if (hb.handbookInstalled) ok("handbook: it knows inbox.mjs --done, restart.md and cycle.mjs end"); if (hb.advice) info(`handbook: ${hb.advice}`); }
  { const cl = cleanupStatus(c); if (cl.problem) bad(`cleanup: ${cl.problem}`); else if (cl.unknown) info("cleanup: the Controller's host did not answer, so it is not known whether the handbook calls cleanup with --apply"); else if (!cl.handbookInstalled) info("cleanup: not checked, no Controller handbook is installed yet (run start)"); else ok("cleanup: the handbook calls it with --apply and no removable work waits"); }
  // The installation must be one version: every script of the bundle is in the Controller directory (and the Front agent's) as the bundle has it,
  // and the Controller's own config, which start keeps whole when it was tuned there, is listed key by key.
  for (const d of destinations(c)) {
    if (!fs.existsSync(`${d.bundle}/${d.bundle.endsWith("controller") ? "CONTROLLER.md" : "FRONT_AGENT.md"}`)) continue;
    let p; try { p = placeBundle({ ...d, apply: false, read: ["factory.config.json"] }); } catch (error) { info(`${d.label}: not compared with the bundle (${error.message})`); continue; }
    if (p.unreachable || !p.dirExists) continue;
    const where = placeWhere(d.host, d.dir), code = p.stale;
    if (code.length) bad(`${d.label} (${where}): ${code.length} script/code file(s) are not the version of this project's bundle (${code.slice(0, 5).join(", ")}${code.length > 5 ? ", …" : ""}): the installation mixes versions. Run \`agentic-factory start\``);
    else ok(`${d.label}: every script/code file is the bundle's (one version)`);
    if (p.missing.length) { bad(`${d.label} (${where}): factory.config.json there ${p.missing[0] === "(not valid JSON)" ? "is not valid JSON" : `lacks ${p.missing.join(", ")}`}, so the scripts cannot run: repair it, or take the project's copy (${d.bundle}/factory.config.json)`); continue; }
    if (!p.kept.some((k) => k.rel === "factory.config.json")) continue;
    const diff = diffKeys(JSON.parse(p.texts["factory.config.json"]), JSON.parse(p.files.get("factory.config.json").toString("utf8")));
    info(`the ${d.label.replace(/ directory$/, "")}'s factory.config.json (${where}) was changed there and differs from the project's in ${diff.length} keys: ${diff.map((x) => x.key).join(", ")}. start keeps it whole; \`cp factory.config.json.new factory.config.json\` there takes the project's`);
  }
  if (!heartbeatOn(c) && c.hosts.controller.heartbeat === false) info("heartbeat off (hosts.controller.heartbeat is false): you wake the Controller yourself");
  { const s = staleLimit(c); if (s.note) info(`stale limit: ${s.note}`); }
  if (!["terminal", "orca-bot"].includes(frontKind(c))) bad(`hosts.frontAgent.kind "${frontKind(c)}" (terminal or orca-bot)`);
  if (frontKind(c) === "orca-bot") {
    const b = botWatchStatus(c);
    if (!b.bot) bad("hosts.frontAgent.bot (kind is orca-bot, but no bot is named)");
    else if (process.env.FACTORY_SKIP_ORCA === "1" || c.agents.runner !== "orca") info(`Front agent bot ${b.bot}: not checked (no Orca here)`);
    else {
      b.botExists ? ok(`Front agent bot ${b.bot}`) : bad(`Front agent bot ${b.bot} (not in \`orca bot list\`: create it in Orca, then run start)`);
      if (b.botExists) b.watchAutomation ? ok(`bot watch automation for ${b.bot}`) : bad(`bot watch automation for ${b.bot} (run start)`);
    }
  }
  for (const t of [c.agents.default, c.agents.fallback?.agent].filter(Boolean)) has(t) ? ok(`${t} CLI`) : info(`${t} CLI not on this machine`);
  { const pi = piOrcaNoteSafe(c, { ssh: true }); if (pi) say(`warn    ${pi.text}`); }
  if (c.agents.runner === "orca") has("orca") || has("orca-ide") ? ok("orca CLI") : bad("orca CLI (runner is orca)");
  if (c.agents.runner === "orca" && process.env.FACTORY_SKIP_ORCA !== "1") orcaRestartNote(c, info);
  // User-level skills: the Controller and Front agent sessions run outside the repo and need these on their host.
  const userSkillDirs = [path.join(os.homedir(), ".claude/skills"), path.join(os.homedir(), ".agents/skills")];
  for (const s of c.agents.runner === "orca" ? ["orchestration", "orca-cli", "writing-for-agents", "retro"] : ["writing-for-agents", "retro"]) userSkillDirs.some((d) => fs.existsSync(path.join(d, s, "SKILL.md"))) ? ok(`user-level skill ${s}`) : bad(`user-level skill ${s} (run: agentic-factory install-skills)`);
  if (c.steering.mode === "github-issues") has("gh") ? ok("gh CLI") : bad("gh CLI (steering is github-issues)");
  for (const h of hostsOf(c).filter((h) => h.kind === "remote" || h.here)) {
    const sshArgs = [...(h.sshConfig ? ["-F", h.sshConfig.replace(/^~/, os.homedir())] : []), "-o", "ConnectTimeout=5", h.ssh];
    // This machine (this-machine): its commands run here, not over an ssh alias that does not resolve.
    const exec = (script) => (h.here ? spawnSync("sh", ["-c", script], { encoding: "utf8" }) : spawnSync("ssh", [...sshArgs, script], { encoding: "utf8" }));
    const r = h.here ? { stdout: "ok" } : exec("echo ok");
    if (h.here) ok(`${h.name} is this machine (recorded with \`this-machine ${h.ssh}\`): checked here, no ssh`);
    else if (r.stdout?.trim() === "ok") ok(`ssh ${h.ssh}`);
    else { bad(`ssh ${h.ssh} reachable`); const hint = selfHint(h, c); if (hint) info(hint.trim()); }
    if (r.stdout?.trim() === "ok" && h.name === c.hosts.controller.host) {
      const sk = exec("for s in orchestration orca-cli writing-for-agents retro; do [ -f ~/.claude/skills/$s/SKILL.md ] || [ -f ~/.agents/skills/$s/SKILL.md ] || echo $s; done").stdout.trim();
      sk ? bad(`${h.name}: user-level skills missing: ${sk.split("\n").join(", ")} (copy ${c.hosts.controller.controllerDir ?? "~/controller"}/skills/* into ~/.claude/skills and ~/.agents/skills there)`) : ok(`${h.name}: user-level skills present`);
    }
    if (r.stdout?.trim() === "ok") {
      // Gates run on every worker host (their workers, their waves; capacity.mjs writes their slots): the project's gate must be there.
      const gd = c.hosts.controller.controllerDir ?? "~/controller";
      const g = exec(`[ -x ${gd}/gate ] && [ -f ${gd}/gate.mjs ] && [ -f ${gd}/factory.config.json ] && echo ok`);
      g.stdout?.trim() === "ok" ? ok(`${h.name}: this project's gate (${gd}/gate)`) : bad(`${h.name}: this project's gate is missing in ${gd} (run \`agentic-factory start\`: it copies gate, gate.mjs and factory.config.json to every worker host)`);
    }
    if (c.agents.runner === "orca" && !h.orcaRepoId) info(`${h.name}: orcaRepoId not set yet`);
  }
  const ctl = hostsOf(c).find((h) => h.name === c.hosts.controller.host);
  if (!ctl || ctl.kind === "local") {
    // This project's gate is its own file in its Controller directory; the shared ~/.local/bin/gate of older factories is not used by it.
    const own = expandHome(`${c.hosts.controller.controllerDir ?? "~/controller"}/gate`);
    fs.existsSync(own) && fs.existsSync(`${own}.mjs`) ? ok(`gate: this project's own (${own.replace(os.homedir(), "~")})`) : !fs.existsSync(path.dirname(own)) ? info("gate: not installed yet (start copies the Controller bundle, and the gate with it)") : bad(`gate: ${own.replace(os.homedir(), "~")} is missing (run \`agentic-factory start\`)`);
    if (fs.existsSync(path.join(os.homedir(), ".local/bin/gate"))) info("a shared gate is still in ~/.local/bin (gate, gate.mjs): this project does not use it. Older projects on this host may; delete it once none does");
  }
  if (ctl) {
    const statusAge = ctl.kind === "local" ? (fs.existsSync(expandHome(`${c.hosts.controller.controllerDir ?? "~/controller"}/status.md`)) ? (Date.now() - fs.statSync(expandHome(`${c.hosts.controller.controllerDir ?? "~/controller"}/status.md`)).mtimeMs) / 60000 : null) : Number(sh("ssh", [...(ctl.sshConfig ? ["-F", ctl.sshConfig.replace(/^~/, os.homedir())] : []), ctl.ssh, `stat -c %Y ${c.hosts.controller.controllerDir ?? "~/controller"}/status.md 2>/dev/null`]) ? (Date.now() / 1000 - Number(sh("ssh", [...(ctl.sshConfig ? ["-F", ctl.sshConfig.replace(/^~/, os.homedir())] : []), ctl.ssh, "stat -c %Y ~/controller/status.md"]))) / 60 : null);
    statusAge === null ? info(`controller status.md not found on ${ctl.name} (controller not started yet)`) : statusAge > 25 ? bad(`controller status.md is ${Math.round(statusAge)} min old`) : ok(`controller status.md ${Math.round(statusAge)} min old`);
  }
  if (c.hosts.frontAgent.preview.enabled) { const r = spawnSync("curl", ["-s", "-m", "2", "-o", "/dev/null", "-w", "%{http_code}", `http://localhost:${c.hosts.frontAgent.preview.port}/`], { encoding: "utf8" }); /^[23]/.test(r.stdout) ? ok(`preview answers on ${c.hosts.frontAgent.preview.port}`) : info(`preview not running on ${c.hosts.frontAgent.preview.port}`); }
  process.exit(fail ? 1 : 0);
}

function doctorTracked(c, ok, bad, info) {
  const hmode = c.hooks?.mode ?? "factory", hdir = c.hooks?.dir ?? c.hooks?.ownDir ?? ".githooks", wantPath = c.hooks?.hooksPath ?? (hmode === "own" ? sh("git", ["config", "core.hooksPath"]) : ".githooks");
  const exe = (f) => fs.existsSync(f) && (fs.statSync(f).mode & 0o111);
  if (hmode === "own") {
    const cur = sh("git", ["config", "core.hooksPath"]);
    cur && cur === (c.hooks?.hooksPath || cur) ? ok(`core.hooksPath=${cur} (own hooks armed)`) : bad(`core.hooksPath=${c.hooks?.hooksPath || hdir}: the own hooks are NOT armed (git config core.hooksPath ${c.hooks?.hooksPath || hdir})`);
    for (const h of ["pre-commit", "pre-push"]) exe(`${hdir}/${h}`) ? ok(`own hook ${hdir}/${h}`) : bad(`own hook ${hdir}/${h} executable`);
    info("hooks.mode = own: the project's own hooks must enforce the review gate; the factory guardrails are not installed and not verified");
  } else {
    sh("git", ["config", "core.hooksPath"]) === wantPath ? ok(`core.hooksPath=${wantPath}`) : bad(`core.hooksPath=${wantPath} (git config core.hooksPath ${wantPath})`);
    fs.existsSync("tools/factory-guardrails.mjs") ? ok("tools/factory-guardrails.mjs") : bad("tools/factory-guardrails.mjs");
    // Every gate must be present AND wired: pre-commit (checks), commit-msg (protected files), pre-push (review gate).
    for (const h of ["pre-commit", "commit-msg", "pre-push"]) exe(`${hdir}/${h}`) && fs.readFileSync(`${hdir}/${h}`, "utf8").includes("factory-guardrails") ? ok(`hook ${hdir}/${h} wired (${hmode})`) : bad(`hook ${hdir}/${h} executable and calling tools/factory-guardrails.mjs`);
    for (const h of HOOK_NAMES) if (fs.existsSync(`${hdir}/${h}.own`)) !exe(`${hdir}/${h}.own`) ? bad(`${hdir}/${h}.own executable`) : isFactoryHook(`${hdir}/${h}.own`) ? bad(`${hdir}/${h}.own is a factory hook mistaken for an own one; delete it`) : ok(`own hook kept as ${hdir}/${h}.own`);
    // The directory core.hooksPath points to must exist: husky's .husky/_ is generated by the install and is absent in a fresh clone or worktree.
    if (!fs.existsSync(wantPath)) bad(`hooks directory ${wantPath} missing${c.hooks?.layout === "husky" ? ` (husky generates it: run \`${c.commands?.install ?? "the install command"}\`)` : ""}: no hook runs here`);
  }
  for (const f of ["AGENTS.md", "docs/coordinator.md", "docs/dev-workflow.md", "docs/review-protocol.md", "docs/architect-protocol.md", "docs/debt.md"]) fs.existsSync(f) ? ok(f) : bad(f);
  fs.existsSync(".agents/skills/ponytail/SKILL.md") ? ok(".agents/skills") : bad(".agents/skills");
}
// The standard in this clone: armed, linked here, and which files deviate from it.
function doctorStandard(ok, bad, info) {
  const dir = path.join(gitCommonDir(), "factory");
  if (!fs.existsSync(path.join(dir, "standard.json"))) { bad("the factory's standard in this clone (a fresh clone: run `agentic-factory start`)"); return; }
  const hooksProblem = checkHooks();
  hooksProblem ? bad(`hooks NOT armed, so no review gate here: ${hooksProblem}`) : ok("hooks armed");
  const standard = JSON.parse(fs.readFileSync(path.join(dir, "standard.json"), "utf8"));
  standard.factoryVersion === PKG.version ? ok(`standard of factory ${standard.factoryVersion} in .git/factory`) : info(`standard of factory ${standard.factoryVersion} in .git/factory, this factory is ${PKG.version}: run update`);
  const root = sh("git", ["rev-parse", "--show-toplevel"]);
  const missing = standard.links.filter((l) => !fs.existsSync(path.join(root, l.path)));
  missing.length ? bad(`${missing.length} links missing in this worktree, first ${missing[0].path}: node ${path.join(dir, "arm.mjs")}`) : ok("standard linked in this worktree");
  const tracked = new Set(sh("git", ["ls-files"]).split("\n"));
  for (const l of standard.links) {
    if (tracked.has(l.path) || [...tracked].some((t) => t.startsWith(`${l.path}/`))) info(`deviates from the standard: ${l.path}`);
    else if (fs.existsSync(path.join(root, l.path)) && !fs.lstatSync(path.join(root, l.path)).isSymbolicLink()) info(`${l.path} is a file of its own but not tracked: git status hides it and a wave's clean deletes it. Commit it with git add -f, or remove it`);
  }
  // A new file in a deviating skill stays excluded: it would never be committed, and a wave's clean deletes it.
  for (const f of sh("git", ["ls-files", "-oi", "--exclude-standard", "--", ".agents/skills", ".claude/skills"]).split("\n").filter(Boolean)) if (!fs.lstatSync(f).isSymbolicLink() && !f.includes("/.git/")) info(`${f} is new in a deviating skill and not tracked: git add -f it`);
  for (const f of ["docs/debt.md"]) fs.existsSync(f) ? ok(f) : bad(f);
}

// --- install-skills ---------------------------------------------------------------------------------
// The Controller and the Front agent run OUTSIDE the project repo (~/controller, ~/front-agent/<project>), so the
// project's .agents/skills are invisible to them. The Orca skills (orchestration, orca-cli) and the writing/retro
// skills they rely on must be installed at user level on every host that runs a Controller or Front agent.
const USER_SKILLS = ["orchestration", "orca-cli", "writing-for-agents", "retro", "handoff", "grilling", "grill-with-docs", "domain-modeling", "wayfinder", "to-spec", "to-tickets", "prototype", "setup-matt-pocock-skills"];
function installSkills() {
  const all = flag("--all");
  const names = all ? walkDirs(path.join(ROOT, "skills")) : USER_SKILLS;
  const targets = [path.join(os.homedir(), ".claude/skills"), path.join(os.homedir(), ".agents/skills")];
  let n = 0;
  for (const t of targets) {
    fs.mkdirSync(t, { recursive: true });
    for (const s of names) {
      const src = path.join(ROOT, "skills", s), dst = path.join(t, s);
      if (!fs.existsSync(src)) continue;
      if (fs.existsSync(dst) && !flag("--force")) { say(`  keep   ${dst} (exists; --force to replace)`); continue; }
      fs.rmSync(dst, { recursive: true, force: true }); fs.cpSync(src, dst, { recursive: true }); n++; say(`  install ${dst}`);
    }
  }
  say(`${n} skills installed. Orca's own guide loads from the binary: \`orca skills get orchestration\`.`);
}
const walkDirs = (dir) => fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);

// --- selfcheck (for the factory repo itself) ------------------------------------------------------
function selfcheck() {
  let fail = 0;
  for (const root of ["controller", "front-agent", "templates", "bin", "server", "standard"]) for (const rel of walk(path.join(ROOT, root))) {
    const full = path.join(ROOT, root, rel);
    if (/\.mjs$/.test(full)) { const r = spawnSync("node", ["--check", full]); if (r.status !== 0) { say(`SYNTAX ${full}`); fail++; } }
    if (/\.sh$|\/gate$|\.githooks\//.test(full)) { const r = spawnSync("bash", ["-n", full]); if (r.status !== 0) { say(`SYNTAX ${full}`); fail++; } }
  }
  const c = JSON.parse(fs.readFileSync(path.join(ROOT, "factory.config.example.json"), "utf8"));
  const vars = templateVars(c);
  for (const dir of ["templates", "controller", "front-agent"]) for (const rel of walk(path.join(ROOT, dir))) { const out = render(fs.readFileSync(path.join(ROOT, dir, rel), "utf8"), vars); const left = out.match(/\{\{[A-Z_]+\}\}/g); if (left) { say(`UNRESOLVED ${dir}/${rel}: ${[...new Set(left)].join(" ")}`); fail++; } }
  // The argument check ships in both bundles and must be the same file.
  if (fs.readFileSync(path.join(ROOT, "controller/cli.mjs"), "utf8") !== fs.readFileSync(path.join(ROOT, "front-agent/cli.mjs"), "utf8")) { say("DIFFERENT controller/cli.mjs and front-agent/cli.mjs: copy the first over the second"); fail++; }
  // Runtime state must never ship in the bundles.
  for (const rel of walk(path.join(ROOT, "controller"))) if (/^(journal\.ndjson|workers\.json|quota\.json|model-tiers\.json|gate-slots.*\.json|capacity-state.*\.json|released-terminals\.json|dispatch-asked\.json|dispatch-settled\.json|wave-handle\.txt|specs\/|logs\/|events\/)/.test(rel)) { say(`RUNTIME STATE in controller/: ${rel}`); fail++; }
  say(fail ? `${fail} problems` : "selfcheck ok");
  process.exit(fail ? 1 : 0);
}

// --- status and start: the Front agent's view and its one-command setup ----------------------------
const readConfig = () => (fs.existsSync("factory.config.json") ? JSON.parse(fs.readFileSync("factory.config.json", "utf8")) : null);
const isAdopted = () => fs.existsSync("factory.config.json") && (fs.existsSync(".factory/manifest.json") || minimal(readConfig()));
const expandHome = (p) => String(p ?? "").replace(/^~(?=\/|$)/, os.homedir());
const sshArgsFor = (h) => [...(h.sshConfig ? ["-F", expandHome(h.sshConfig)] : []), "-o", "ConnectTimeout=5", h.ssh];
// Seen from the machine this runs on, a configured remote host that is this machine is local: its files are read and written directly,
// its crontab is this user's, its Orca is the local one. That is resolved here, once, in the host lists the commands use; the config
// itself and what is rendered from it (templateVars) still describe the host as the other machines see it, so a laptop and the server
// render the same files. Which host is this machine is the marker's to say (`this-machine`, front-agent/hosts.mjs), never a guess.
const eff = (h, c) => (h && h.kind === "remote" && isThisMachine(h, c.project?.name, cwd) ? { ...h, kind: "local", orcaEnvironment: "", here: true } : h);
const hostsOf = (c) => (c.hosts.workers ?? []).map((h) => eff(h, c));
const cloneDir = (h, c) => cloneDirOf(h, c.project.name);
// A worker host the config calls local, seen from a machine that is a configured remote host, is the human's own machine.
const laptopNote = (c) => {
  if (!hostsOf(c).some((h) => h.here)) return;
  const others = hostsOf(c).filter((h) => h.kind === "local" && !h.here).map((h) => h.name);
  if (others.length) say(`Note: ${others.join(", ")} (kind local in the config) ${others.length > 1 ? "are" : "is"} the human's own machine, not this one: its clone, standard and Front side are set up by running update and start there; they are not touched from here.${others.includes(c.hosts.controller.host) ? " The config also names it as the Controller's host: start run here installs the Controller on this machine, not there." : ""}`);
};
// The one thing a person has to tell a machine: that a host with an ssh target it cannot resolve is itself.
// True when `dir` is a clone (or worktree) of the repository this runs in: the same git common directory.
const sameRepo = (dir) => sameRepository(dir, cwd);
const selfHint = (h, c) => {
  const dir = cloneDir(h, c), shown = dir.replace(os.homedir(), "~");
  if (!sameRepo(dir)) {
    // A second clone on the host itself: the target is recorded here, or the host's clone lies here.
    if (!ownEntry()?.ssh.includes(h.ssh) && !fs.existsSync(path.join(dir, ".git"))) return "";
    return ` This may be ${h.name} itself, but this checkout is not that host's clone (${shown}) or a worktree of it, so it is reached over ssh: if this machine is ${h.name}, run this in that clone.`;
  }
  return ` This checkout is that host's clone (${shown}): if this machine is ${h.name}, say so once with \`agentic-factory this-machine ${h.ssh}\`, and the CLI works here without ssh.`;
};
function thisMachine() {
  const c = fs.existsSync("factory.config.json") ? readConfig() : null;
  const [, ...rest] = args, marker = readMarker(), target = rest.find((a) => !a.startsWith("--")) ?? "";
  const save = (machines) => (machines.length ? writeFileAtomic(markerFile(), JSON.stringify({ machines }, null, 2) + "\n") : fs.rmSync(markerFile(), { force: true }));
  const isOwn = (e) => e.machineId === machineId() && e.hostname === hostName();
  if (!c && target && !flag("--forget")) { say("Run this in the project: it needs its factory.config.json to check that the host is this machine. Nothing recorded."); process.exit(1); }
  if (flag("--forget")) {
    // This machine's entry only (a home shared by several machines holds one entry each): one target, or all of them.
    save(marker.machines.map((e) => (isOwn(e) ? { ...e, ssh: target ? e.ssh.filter((t) => t !== target) : [] } : e)).filter((e) => e.ssh.length));
    say(target ? `${target} is no longer recorded as this machine.` : "Nothing is recorded as this machine any more."); return;
  }
  if (!target) {
    const own = ownEntry(marker);
    say(marker.missing ? "No host is recorded as this machine." : `Recorded in ${markerFile().replace(os.homedir(), "~")}: ${marker.machines.map((e) => `${e.hostname} (${e.ssh.join(", ")})${isOwn(e) ? " ← this machine" : ""}`).join("; ")}${own ? "" : ". None of it counts for this machine (another machine, another host name, or no machine id here)"}`);
    if (c) for (const h of c.hosts.workers.filter((h) => h.kind === "remote")) say(`  ${h.name} (${h.ssh}): ${isThisMachine(h, c.project.name, cwd) ? "this machine, handled locally" : "another machine, reached over ssh"}`);
    return;
  }
  if (!machineId()) { say("This machine has no machine id (/etc/machine-id, IOPlatformUUID), so a record could not be told from another machine's: nothing recorded."); process.exit(1); }
  const hosts = (c?.hosts.workers ?? []).filter((h) => h.kind === "remote" && h.ssh === target);
  // The target must also belong to a host whose clone is this repository: another machine that happens to be unreachable right now never qualifies.
  if (hosts.length && !sameRepo(cloneDir(hosts[0], c))) { say(`${target} is the host ${hosts[0].name}, whose clone ${cloneDir(hosts[0], c).replace(os.homedir(), "~")} is not this repository on this machine, so this cannot be that host. Run this in its clone (hosts.workers[].projectDir or projectsDir/<project>). Nothing recorded.`); process.exit(1); }
  if (c && !hosts.length) { say(`No remote host in this project's factory.config.json has the ssh target ${target} (${c.hosts.workers.filter((h) => h.kind === "remote").map((h) => `${h.name}: ${h.ssh}`).join("; ") || "no remote host"}). Nothing recorded.`); process.exit(1); }
  if (sshUser(target) && sshUser(target) !== os.userInfo().username) { say(`${target} names the user ${sshUser(target)}, and this runs as ${os.userInfo().username}: that is not this login on this machine. Nothing recorded.`); process.exit(1); }
  // An ssh target that answers from here is either another machine or one this machine can already reach: marking it would send the work to the wrong place.
  const r = spawnSync("ssh", [...(hosts[0]?.sshConfig ? ["-F", expandHome(hosts[0].sshConfig)] : []), "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", target, "echo ok"], { encoding: "utf8" });
  if (r.stdout?.trim() === "ok") { say(`${target} answers over ssh from here, so the CLI reaches it that way already (or it is another machine). Nothing recorded; only a target that does not resolve here but is this machine needs this.`); return; }
  // The target is declared with the sshConfig that resolves it for this project (isThisMachine compares both).
  const { [target]: _before, ...configs } = ownEntry(marker)?.sshConfig ?? {};
  if (hosts[0]?.sshConfig) configs[target] = hosts[0].sshConfig;
  save([...marker.machines.filter((e) => !isOwn(e)), { machineId: machineId(), hostname: hostName(), ssh: [...new Set([...(ownEntry(marker)?.ssh ?? []), target])], ...(Object.keys(configs).length ? { sshConfig: configs } : {}) }]);
  say(`Recorded: ${target} is this machine (${hostName()}, ${markerFile().replace(os.homedir(), "~")}). update, doctor, start and status now do locally what they would do over ssh. If this machine is cloned, the clone must get its own machine id or host name, or run \`agentic-factory this-machine --forget\`.`);
}

// Pi workers under the Orca runner: Orca starts pi itself, so the factory can pass it no arguments and no tool exclusion. Such a worker
// runs with the human's own pi extensions, and an extension's question tool opens a dialog nobody answers (docs/orca.md, "Workers never
// ask the human"). A warning, never a failure: it changes no exit code. It reads pi's settings (PI_CODING_AGENT_DIR, else ~/.pi/agent) and
// the names in its extensions directory, read only; "installed" is not "active". `ssh` true also reads remote worker hosts (doctor does,
// status stays on this machine).
const PI_QUESTION_EXTENSION = /ask[-_]?user|question|interview/i;
// Names come from a file on a host and are printed: keep printable ASCII on one line, at most 120 characters, and at most 10 names.
const piCleanName = (s) => String(s).replace(/[^\x20-\x7e]/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
function piQuestionExtensions(settingsText, extensionNames) {
  let settings = null;
  try { settings = JSON.parse(settingsText || "{}"); } catch { /* an unreadable settings file names nothing */ }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) settings = {};
  const entries = [...(Array.isArray(settings.packages) ? settings.packages.map((p) => (typeof p === "string" ? p : p?.source)) : []), ...(Array.isArray(settings.extensions) ? settings.extensions : []), ...extensionNames];
  const names = [...new Set(entries.filter((e) => typeof e === "string" && PI_QUESTION_EXTENSION.test(e)).map(piCleanName).filter(Boolean))];
  return names.length > 10 ? [...names.slice(0, 10), `... (${names.length - 10} more)`] : names;
}
// Never throws: whatever the files or the host hold, doctor and status go on and keep their exit code.
function piOrcaNoteSafe(c, opts) { try { return piOrcaNote(c, opts); } catch { return null; } }
function piOrcaNote(c, { ssh = false } = {}) {
  const a = c?.agents ?? {};
  if ((a.runner ?? "orca") !== "orca" || !(a.default === "pi" || a.fallback?.agent === "pi" || Object.keys(a.piRoleModels ?? {}).length)) return null;
  const workers = c.hosts?.workers?.length ? hostsOf(c) : [{ name: "local", kind: "local" }];
  const detected = [], unread = [], checked = [];
  // Run on a configured host that is this machine, a host of kind local is the human's own machine (laptopNote).
  const onHere = workers.some((h) => h.here);
  let localDone = false;
  for (const h of workers) {
    let names = null;
    if ((h.kind ?? "local") === "local") {
      if (onHere && !h.here) { unread.push(`${h.name} (the human's own machine, not this one)`); continue; }
      if (localDone) continue;
      localDone = true;
      const dir = expandHome(process.env.PI_CODING_AGENT_DIR || "~/.pi/agent");
      const read = (f) => { try { return fs.readFileSync(path.join(dir, f), "utf8"); } catch { return null; } };
      const settings = read("settings.json");
      let ext = []; try { ext = fs.readdirSync(path.join(dir, "extensions")); } catch { /* none */ }
      if (settings !== null || ext.length) names = piQuestionExtensions(settings, ext);
    } else if (ssh) {
      // The marker carries a random part the remote file cannot know, so no line of it can split the output; a missing extensions
      // directory is an empty one (`; true`); only a failed ssh (or no marker in the answer) counts as unreadable.
      const marker = `--pi-extensions-${randomBytes(8).toString("hex")}--`;
      const r = spawnSync("ssh", [...sshArgsFor(h), `d="\${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"; cat "$d/settings.json" 2>/dev/null; echo; echo "${marker}"; ls "$d/extensions" 2>/dev/null; true`], { encoding: "utf8", timeout: 20000, maxBuffer: 8 * 1024 * 1024 });
      const at = r.status === 0 && typeof r.stdout === "string" ? r.stdout.lastIndexOf(`\n${marker}\n`) : -1;
      if (at >= 0) names = piQuestionExtensions(r.stdout.slice(0, at), r.stdout.slice(at + marker.length + 2).split("\n").filter(Boolean));
    } else { unread.push(`${h.name} (remote host: only doctor checks it)`); continue; }
    if (names === null) { unread.push(`${h.name} (pi's settings could not be read)`); continue; }
    checked.push(h.name);
    if (names.length) detected.push({ host: h.name, names });
  }
  const text = "pi workers under the Orca runner may run with the human's own pi extensions and with Orca's default arguments for pi: the factory can pass the agent nothing. A question tool from an extension can hang such a worker at a dialog nobody answers. What to do: remove the extension on the worker host, or try setting default arguments for pi in Orca (`--exclude-tools ask_user_question,question,questionnaire`, plus the name of any other question tool; the flag needs pi 0.77.0 or later, an older pi may refuse to start with it) and check on one real worker that they apply (ask it to list its tools)."
    + (detected.length ? ` Found in pi's settings: ${detected.map((d) => `${d.host}: ${d.names.join(", ")}`).join("; ")} (installed, not necessarily active).` : checked.length ? ` No question extension found by name (ask-user, question, interview) in pi's settings on ${checked.join(", ")}.` : "")
    + (unread.length ? ` Not checked: ${unread.join(", ")}; this check covers only the hosts it could read.` : "");
  return { text, detected, checked, unread };
}
const controllerTitle = (c) => `${c.project.name} · Controller`;
// The Controller's identity: the handle from the receipt of the `terminal create` that start itself performed, recorded at that
// moment with the worktree it was created in (controller-terminal.txt in the Controller directory: handle, newline, worktree).
// It is never taken from a lookup later (controller/controller-terminal.mjs), and a record that is gone, orphaned or in
// another worktree is dropped. Empty where nothing was recorded.
const HANDLE = /^[\w.:-]{1,100}$/;
const controllerHost = (c) => hostsOf(c).find((h) => h.name === c.hosts.controller.host);
const handleFile = (c) => `${c.hosts.controller.controllerDir ?? "~/controller"}/controller-terminal.txt`.replace(/^~(?=\/|$)/, "$HOME");
const localHandleFile = (c) => expandHome(handleFile(c).replace(/^\$HOME/, "~"));
const recordedHandle = (c) => {
  const host = controllerHost(c);
  const text = !host || host.kind === "local" ? (() => { try { return fs.readFileSync(localHandleFile(c), "utf8"); } catch { return ""; } })() : sh("ssh", [...sshArgsFor(host), `cat "${handleFile(c)}" 2>/dev/null`]);
  const [handle = "", worktree = ""] = String(text).split("\n").map((l) => l.trim());
  return HANDLE.test(handle) ? { handle, worktree } : { handle: "", worktree: "" };
};
function recordHandle(c, ctl, handle, worktree) {
  if (!HANDLE.test(String(handle ?? ""))) return;
  const text = `${handle}\n${String(worktree ?? "").replace(/[\r\n]/g, "")}\n`;
  try {
    if (ctl.kind === "local") fs.writeFileSync(localHandleFile(c), text);
    else spawnSync("ssh", [...sshArgsFor(ctl), `printf '%s\\n%s\\n' ${handle} '${String(worktree ?? "").replace(/'/g, "")}' > "${handleFile(c)}"`], { encoding: "utf8" });
  } catch { /* the Controller's name still finds it */ }
}
function dropRecordedHandle(c, ctl) {
  try {
    if (ctl.kind === "local") fs.rmSync(localHandleFile(c), { force: true });
    else spawnSync("ssh", [...sshArgsFor(ctl), `rm -f "${handleFile(c)}"`], { encoding: "utf8" });
  } catch { /* retried at the next start */ }
}
// Where the Controller may show up, from the same function the heartbeat uses (controllerPlaces): the checkout start ran in,
// the one recorded with the handle, the configured project directory and the Controller directory, on the Controller's host.
function controllerDirs(c) {
  const host = controllerHost(c);
  const dir = c.hosts.controller.controllerDir ?? "~/controller";
  const configured = host?.projectDir ?? (host?.projectsDir ? `${host.projectsDir}/${c.project.name}` : "");
  const recordedWorktree = recordedHandle(c).worktree;
  if (!host || host.kind === "local") return controllerPlaces({ cwd, projectDir: configured, controllerDir: dir, recordedWorktree, home: os.homedir() });
  const home = /^~(?:\/|$)/.test(configured) || dir.startsWith("~") ? sh("ssh", [...sshArgsFor(host), 'printf "%s\\n" "$HOME"']) : "";
  return controllerPlaces({ projectDir: configured, controllerDir: dir, recordedWorktree, home });
}
// What Orca lists for the Controller (controller/controller-terminal.mjs): the Controller, several that cannot be told apart,
// ones named like it that are not confirmed, and the unnamed agent sessions that are never taken. The session that runs this
// command is never a candidate: it is the Front agent's own. null where Orca was not asked or did not answer.
const controllerTerminal = (c) => {
  const host = controllerHost(c);
  const where = host?.kind === "remote" && host.orcaEnvironment ? ["--environment", host.orcaEnvironment] : [];
  if (process.env.FACTORY_SKIP_ORCA === "1") return null;
  try {
    const terminals = JSON.parse(sh(ORCA_BIN, ["terminal", "list", ...where, "--json"])).result?.terminals;
    return Array.isArray(terminals) ? locateController(terminals, { title: controllerTitle(c), controllerDir: c.hosts.controller.controllerDir ?? "~/controller", handle: recordedHandle(c).handle, dirs: controllerDirs(c), exclude: [process.env.ORCA_TERMINAL_HANDLE].filter(Boolean) }) : null;
  } catch { return null; }
};
const hasControllerTerminal = (c) => Boolean(controllerTerminal(c)?.terminal);

// The waivers in the Controller's journal (controller/waiver.mjs: the recorded decision of the Front agent or the owner that a failed review holds no blocker). Same host rules as status.md.
function controllerWaivers(c) {
  const ctl = controllerHost(c);
  const file = `${c.hosts.controller.controllerDir ?? "~/controller"}/journal.ndjson`;
  let text = "";
  try { text = !ctl || ctl.kind === "local" ? (fs.existsSync(expandHome(file)) ? fs.readFileSync(expandHome(file), "utf8") : "") : sh("ssh", [...sshArgsFor(ctl), `f=${file}; grep -a '"type":"waiver"' "$f" 2>/dev/null`]); } catch { /* no journal: no waivers */ }
  const list = text.split("\n").flatMap((l) => { try { const e = JSON.parse(l); return e.type === "waiver" && e.by === "waiver.mjs" ? [{ task: e.task, commit: e.head, decider: e.decider, followUp: e.followUp, findings: e.findings, at: e.ts }] : []; } catch { return []; } });
  return { count: list.length, list };
}

// Reads the Controller's status.md (local file or over ssh): age in minutes and the open "Needs <human>" items.
function controllerStatus(c) {
  const ctl = controllerHost(c);
  const file = `${c.hosts.controller.controllerDir ?? "~/controller"}/status.md`;
  let text = "", ageMin = null;
  if (!ctl || ctl.kind === "local") {
    const f = expandHome(file);
    if (fs.existsSync(f)) { text = fs.readFileSync(f, "utf8"); ageMin = Math.round((Date.now() - fs.statSync(f).mtimeMs) / 60000); }
  } else {
    const out = sh("ssh", [...sshArgsFor(ctl), `f=${file}; [ -f "$f" ] && { stat -c %Y "$f" 2>/dev/null || stat -f %m "$f"; cat "$f"; }`]);
    if (out) { const [ts, ...rest] = out.split("\n"); ageMin = Math.round((Date.now() / 1000 - Number(ts)) / 60); text = rest.join("\n"); }
  }
  const lines = (text.split(/^## /m).find((s) => /^Needs\b/.test(s)) ?? "").split("\n").slice(1);
  const separator = (l = "") => /^\s*\|?\s*:?-{3}/.test(l);
  const needs = lines.filter((l, i) => /^\s*([-*]|\d+\.|\|)/.test(l) && !separator(l) && !(l.trim().startsWith("|") && separator(lines[i + 1])) && !/^(none|nothing|keine)$/i.test(l.replace(/^\s*(?:[-*]|\d+\.|\|)\s*/, "").replace(/\|\s*$/, "").trim()));
  return { host: ctl?.name ?? "local", kind: ctl?.kind ?? "local", ageMin, needs: needs.map((l) => l.trim()) };
}

function collectStatus() {
  const c = readConfig();
  const major = Number(process.versions.node.split(".")[0]);
  const runner = c?.agents?.runner ?? "orca";
  const orcaInstalled = has("orca") || has("orca-ide");
  const orcaRunning = orcaInstalled && process.env.FACTORY_SKIP_ORCA !== "1" ? /"ok":\s*true/.test(sh(ORCA_BIN, ["status", "--json"])) : false;
  const agents = ["codex", "claude", "pi"].filter(has);
  const prerequisites = [
    { item: "node >= 22", ok: major >= 22, fix: "install Node 22 or newer" },
    { item: "git repository", ok: spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { stdio: "ignore" }).status === 0, fix: "git init" },
    { item: "git identity", ok: Boolean(sh("git", ["config", "user.name"]) && sh("git", ["config", "user.email"])), fix: "git config --global user.name … and user.email …" },
    ...(runner === "orca" ? [{ item: "Orca installed", ok: orcaInstalled, fix: "install Orca: https://github.com/stablyai/orca" }, { item: "Orca running", ok: orcaRunning || process.env.FACTORY_SKIP_ORCA === "1", fix: `${ORCA_BIN} open --json` }] : []),
    { item: "agent CLI", ok: c ? has(c.agents.default) : agents.length > 0, fix: c ? `install and log in to ${c.agents.default}` : "install and log in to codex, claude or pi" },
    ...(c?.steering?.mode === "github-issues" ? [{ item: "gh CLI", ok: has("gh"), fix: "install gh and run gh auth login" }] : []),
  ];
  const s = { factory: PKG.version, project: cwd, prerequisites, initialised: Boolean(c && isAdopted()) };
  if (!s.initialised) { s.phase = prerequisites.every((p) => p.ok) ? "onboarding" : "prerequisites"; s.next = s.phase === "onboarding" ? "run the onboarding as a conversation: init --print-questions, then init --answers <file>" : "fix the missing prerequisites (they need the human)"; return s; }
  const userSkill = (n) => [".claude/skills", ".agents/skills"].some((d) => fs.existsSync(path.join(os.homedir(), d, n, "SKILL.md")));
  const ctl = controllerStatus(c);
  const located = controllerTerminal(c);
  const ctlTerminal = Boolean(located?.terminal);
  const terminalProblem = located?.terminal ? null : located?.ambiguous.length ? `${located.ambiguous.length} terminals run an agent in this project and none is recorded as the Controller` : located?.unconfirmed.length ? "a terminal named like the Controller is not confirmed as an agent running in this project" : located?.unnamed.length ? `no Controller is recorded or named; ${located.unnamed.length} other agent session${located.unnamed.length > 1 ? "s run" : " runs"} in this project's checkout and ${located.unnamed.length > 1 ? "are" : "is"} never taken for it: run \`start\`` : null;
  s.setup = {
    hooksArmed: minimal(c) ? !checkHooks() : (c.hooks?.mode ?? "factory") === "own" || sh("git", ["config", "core.hooksPath"]) === (c.hooks?.hooksPath ?? ".githooks"),
    userSkills: ["orchestration", "orca-cli"].every(userSkill),
    frontAgentBundle: fs.existsSync(path.join(os.homedir(), "front-agent", c.project.name, "FRONT_AGENT.md")),
    statusWatch: statusWatchRuns(c),
    gate: { own: fs.existsSync(expandHome(`${c.hosts.controller.controllerDir ?? "~/controller"}/gate.mjs`)), sharedLeftover: fs.existsSync(path.join(os.homedir(), ".local/bin/gate")) },   // on this machine; the shared one is not used by this project
    controller: { host: ctl.host, statusAgeMin: ctl.ageMin, terminal: ctlTerminal, ...(terminalProblem ? { terminalProblem } : {}), running: ctlTerminal || (ctl.ageMin !== null && ctl.ageMin <= 25) },
    heartbeat: heartbeatStatus(c),
    cleanup: cleanupStatus(c),
    handbook: handbookStatus(c),
    restartLeftover: restartLeftoverStatus(c),
    ...((pi) => (pi ? { piOrca: pi } : {}))(piOrcaNoteSafe(c)),
  };
  // A bot Front agent: the bot and its watch automation instead of the terminal's status watch.
  if (frontKind(c) === "orca-bot") { s.setup.frontAgent = { kind: "orca-bot", ...botWatchStatus(c) }; s.setup.statusWatch = false; }   // a bot is woken by its automation (setup.frontAgent.watchAutomation), not by a status watch
  // The work: design exports, tickets by status, domain and architecture documents, open debt, open questions.
  const features = fs.existsSync("design") ? fs.readdirSync("design", { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : [];
  const { tickets, needsHuman } = readTickets(c);
  ctl.needs.push(...needsHuman);
  const runs = tickets.notReadyToCode.length ? controllerReadyMode(c) : readyMode(c), inProgress = c.steering?.inProgressLabel ?? "in-progress";
  const n = (k) => tickets.byStatus[k] ?? 0;
  // With the check on enforce a ready ticket that is not ready to code is not taken, so it is no running work.
  const stuck = (runs ?? readyMode(c)) === "warn" ? 0 : tickets.notReadyToCode.length;   // unread: counted by the project's setting
  const readyCount = c.steering.mode === "github-issues" ? n(c.steering.readyLabel ?? "ready-for-agent") : n("ready");   // the one state that means ready to code in this mode
  const active = readyCount - stuck + n("building") + n("review") + n("passed") + n(inProgress);
  const drafts = n("draft") + n("needs-triage") + n("needs-info") + stuck;
  const adrs = fs.existsSync("docs/adr") ? fs.readdirSync("docs/adr").filter((f) => /\.md$/.test(f) && !/0000-template/.test(f)).length : 0;
  // The template's example row (placeholders in angle brackets) is not debt.
  const debtOpen = fs.existsSync("docs/debt.md") ? fs.readFileSync("docs/debt.md", "utf8").split("\n").filter((l) => /\|\s*open\s*\|/.test(l) && !/<[a-z][^>]*>/.test(l)).length : 0;
  s.work = { designedFeatures: features, tickets, adrs, architecture: fs.existsSync("ARCHITECTURE.md"), glossary: ["GLOSSARY.md", "CONTEXT.md", "docs/glossary.md"].some((f) => fs.existsSync(f)), debtOpen, needsHuman: ctl.needs, waivers: controllerWaivers(c) };
  // The phase is a hint for the Front agent's next question, derived from what is in the repo; the human decides.
  const setupMissing = !s.setup.hooksArmed || !s.setup.userSkills || !s.setup.frontAgentBundle || !s.setup.controller.running;
  if (!prerequisites.every((p) => p.ok)) [s.phase, s.next] = ["prerequisites", "fix the missing prerequisites (they need the human)"];
  else if (setupMissing) [s.phase, s.next] = ["start", `run \`start\`: user-level skills, the Front agent bundle and the Controller`];
  else if (ctl.needs.length) [s.phase, s.next] = ["decisions", "the Controller waits for the human: ask the open questions one at a time"];
  else if (!features.length && !tickets.total) [s.phase, s.next] = ["outside-in: surface", "sketch the surface of the first feature with the human (design tool or a clickable fake with the prototype skill), export it to design/<feature>/"];
  else if (drafts || (features.length > tickets.total && !active)) [s.phase, s.next] = ["outside-in: data and logic", "for the designed features: list data in and out on the fake, agree the logic in words and a diagram (grilling), then write the tickets and sharpen each before it becomes ready (grill-with-docs against the specification, the code and the glossary; the result goes into the ticket)"];
  else if (active) [s.phase, s.next] = ["building", "the Controller works on the ready tickets: show the status table; accept what reaches main on the preview"];
  else [s.phase, s.next] = ["accept and next", "accept what was integrated on the preview, then choose the next feature"];
  // A hint, not a phase: a laptop that slept or a machine without cron must not hide open questions behind `start`.
  if (s.setup.frontAgentBundle && watchRequired(c) && !s.setup.statusWatch) s.next = `The status watch is not running, so finished work and open questions do not reach you: run \`start\`, and if that does not help, \`doctor\`. Then: ${s.next}`;
  else if (watchRequired(c) && readWatchProblem(c)) s.next = `The status watch runs but cannot reach your terminal (${readWatchProblem(c)}). Then: ${s.next}`;
  else if (s.setup.frontAgent && process.env.FACTORY_SKIP_ORCA !== "1" && c.agents.runner === "orca" && !(s.setup.frontAgent.botExists && s.setup.frontAgent.watchAutomation)) s.next = `${s.setup.frontAgent.botExists ? `The bot "${s.setup.frontAgent.bot}" has no watch automation, so finished work and open questions do not wake it: run \`start\`` : `The Front agent bot "${s.setup.frontAgent.bot ?? "(hosts.frontAgent.bot is empty)"}" is not in \`orca bot list\`: create it in Orca, then run \`start\``}. Then: ${s.next}`;
  // The same kind of hint: a Controller nobody wakes from outside stays idle after each worker.
  const hb = s.setup.heartbeat;
  if (hb.enabled && !hb.unknown && s.phase !== "start" && (!hb.scheduled || hb.problem)) s.next = `${hb.scheduled ? `The heartbeat is scheduled but ${hb.problem}` : "The heartbeat is not scheduled"}, so nothing wakes the Controller when a worker finishes: run \`start\` (or set hosts.controller.heartbeat to false if you wake it yourself). Then: ${s.next}`;
  if (s.setup.cleanup.problem && s.phase !== "start") s.next = `Cleanup does not run: ${s.setup.cleanup.problem}. Then: ${s.next}`;
  if (s.setup.handbook?.problem && s.phase !== "start") s.next = `The Controller's handbook is old: ${s.setup.handbook.problem}. Then: ${s.next}`;
  s.hints = [
    ...(s.setup.handbook?.advice ? [s.setup.handbook.advice] : []),
    ...(s.setup.gate.sharedLeftover ? ["a shared gate is still in ~/.local/bin: this project does not use it (its gate is in its Controller directory); delete it once no older project on this host uses it"] : []),
    ...(s.work.tickets.waitingForYou?.length ? [`${s.work.tickets.waitingForYou.length} ticket${s.work.tickets.waitingForYou.length > 1 ? "s wait" : " waits"} for the human's answer (needs-info: ${s.work.tickets.waitingForYou.join(", ")}): put them in the status table, ask the open questions one at a time`] : []),
    ...(s.work.tickets.notReadyToCode?.length ? [notReadyText(c, s.work.tickets.notReadyToCode, runs)] : []),
    ...(!s.work.glossary ? ["the business terms are not written down yet (no GLOSSARY.md): capture them with domain-modeling while specifying"] : []),
    ...(c.architecture?.mode === undefined ? ["no decision on ARCHITECTURE.md yet: ask the human, then set architecture.mode to architect or off in factory.config.json and run update"] : []),
    ...(c.architecture?.mode === "architect" && !s.work.architecture ? ["no ARCHITECTURE.md yet: the Controller starts the baseline (mkspec baseline)"] : []),
    ...(debtOpen ? [`${debtOpen} open debt items: they must be closed or accepted before a release`] : []),
  ];
  return s;
}

function status() {
  const s = collectStatus();
  if (flag("--json")) { console.log(JSON.stringify(s, null, 2)); return; }
  say(`agentic-factory ${s.factory}: ${s.project}`);
  for (const p of s.prerequisites) say(`${p.ok ? "OK     " : "MISSING"} ${p.item}${p.ok ? "" : `  (${p.fix})`}`);
  if (s.setup) {
    const st = s.setup;
    say(`${st.hooksArmed ? "OK     " : "MISSING"} hooks armed`);
    say(`${st.userSkills ? "OK     " : "MISSING"} user-level skills (orchestration, orca-cli)`);
    say(`${st.frontAgentBundle ? "OK     " : "MISSING"} Front agent bundle`);
    say(`${st.gate.own ? "OK     " : "info   "} gate: ${st.gate.own ? "this project's own (Controller directory)" : "not in the Controller directory on this machine"}${st.gate.sharedLeftover ? "; a shared ~/.local/bin/gate is left over and not used" : ""}`);
    if (st.frontAgent) say(`${st.frontAgent.botExists ? "OK     " : "MISSING"} Front agent bot ${st.frontAgent.bot ?? "(hosts.frontAgent.bot is empty)"}\n${st.frontAgent.watchAutomation ? "OK     " : "MISSING"} its watch automation`);
    if (st.heartbeat.enabled) say(st.heartbeat.unknown ? "info    heartbeat: the Controller's host did not answer" : st.heartbeat.scheduled ? `${st.heartbeat.problem ? "MISSING" : "OK     "} heartbeat (${st.heartbeat.scheduled})${st.heartbeat.problem ? `: ${st.heartbeat.problem}` : st.heartbeat.lastOkAt ? `, ran fine at ${st.heartbeat.lastOkAt}` : ""}` : st.heartbeat.installed ? "MISSING heartbeat (run start)" : "info    heartbeat not scheduled yet (run start)");
    if (st.cleanup?.problem) say(`MISSING cleanup: ${st.cleanup.problem}`);
    if (st.handbook?.problem) say(`MISSING handbook: ${st.handbook.problem}`);
    if (st.restartLeftover?.problem) say(`MISSING restart: ${st.restartLeftover.problem}`);
    if (st.piOrca) say(`warn    ${st.piOrca.text}`);
    say(`${st.controller.running ? "OK     " : "MISSING"} Controller on ${st.controller.host}${st.controller.statusAgeMin !== null ? ` (status.md ${st.controller.statusAgeMin} min old)` : ""}${st.controller.terminalProblem ? `: ${st.controller.terminalProblem}` : ""}`);
    const w = s.work;
    say(`\nDesigned features: ${w.designedFeatures.length ? w.designedFeatures.join(", ") : "none"}`);
    say(`Tickets: ${w.tickets.total ? Object.entries(w.tickets.byStatus).map(([k, v]) => `${v} ${k}`).join(", ") : w.tickets.unavailable ?? "none"}`);
    if (w.tickets.waitingForYou?.length) say(`Waiting for the human (needs-info): ${w.tickets.waitingForYou.join(", ")}`);
    if (w.tickets.notReadyToCode?.length) say(`Marked ready, not ready to code: ${w.tickets.notReadyToCode.map((t) => `${t.id} (${t.missing.join(", ")})`).join("; ")}`);
    say(`ADRs: ${w.adrs} · ARCHITECTURE.md: ${w.architecture ? "yes" : "no"} · glossary: ${w.glossary ? "yes" : "no"} · open debt: ${w.debtOpen}`);
    if (w.needsHuman.length) say(`Needs the human:\n  ${w.needsHuman.join("\n  ")}`);
    if (w.waivers.count) say(`Waivers (a failed review decided to hold no blocker, ${w.waivers.count}):\n  ${w.waivers.list.map((x) => `${x.task} ${String(x.commit).slice(0, 10)} by the ${x.decider}, follow-up ${x.followUp}`).join("\n  ")}`);
  }
  say(`\nPhase: ${s.phase}\nNext:  ${s.next}`);
  for (const h of s.hints ?? []) say(`Hint:  ${h}`);
}

// The heartbeat wakes the Controller from outside (controller/heartbeat.mjs). hosts.controller.heartbeat: false opts out;
// "external" says the host's own scheduler (systemd, a supervisor) runs it, so start schedules nothing and doctor only checks that it runs.
// Scheduled like the status watch: launchd on a local macOS Controller (crontab can be refused there), cron elsewhere.
// A cron line that is already there stays, so an existing installation keeps its schedule (its PATH is brought up to date).
// Returns the number of failures.
const heartbeatOn = (c) => process.env.FACTORY_SKIP_ORCA !== "1" && c.agents.runner === "orca" && c.hosts.controller.heartbeat !== false;
const heartbeatDir = (c) => c.hosts.controller.controllerDir ?? "~/controller";
const launchdPlistPath = (label) => path.join(os.homedir(), "Library/LaunchAgents", `${label}.plist`);
const heartbeatJob = (c) => heartbeatLabel(c.project.name, path.resolve(expandHome(heartbeatDir(c))));
const useLaunchd = (ctl) => ctl.kind === "local" && (process.env.FACTORY_SCHEDULER ?? (process.platform === "darwin" ? "launchd" : "cron")) === "launchd";
const onController = (ctl, script) => (ctl.kind === "local" ? spawnSync("sh", ["-c", script], { encoding: "utf8" }) : spawnSync("ssh", [...sshArgsFor(ctl), script], { encoding: "utf8" }));
const HEARTBEAT_SILENT_MIN = 3;   // heartbeat.mjs touches heartbeat.alive on every run, and runs every minute
// Minutes since the newest of these files in the Controller directory was written; null: none exists, undefined: the host did
// not answer. heartbeat.alive is written when a run starts, heartbeat.ok when one got through (controller/heartbeat.mjs).
function fileAgeMin(ctl, dir, names) {
  if (ctl.kind === "local") {
    const t = Math.max(0, ...names.map((n) => { try { return fs.statSync(path.join(expandHome(dir), n)).mtimeMs; } catch { return 0; } }));
    return t ? (Date.now() - t) / 60000 : null;
  }
  const d = dir.replace(/^~(?=\/|$)/, "$HOME");
  const r = spawnSync("ssh", [...sshArgsFor(ctl), `for n in ${names.join(" ")}; do stat -c %Y "${d}/$n" 2>/dev/null || stat -f %m "${d}/$n" 2>/dev/null; done | sort -n | tail -1`], { encoding: "utf8" });
  const t = Number((r.stdout ?? "").trim());
  return r.status !== 0 ? undefined : t ? (Date.now() / 1000 - t) / 60 : null;
}
const clock = (minAgo) => new Date(Date.now() - minAgo * 60000).toTimeString().slice(0, 5);
// What schedules it: "cron", "launchd" or nothing (with the launchd job's last exit code); unknown where the host did not answer.
function heartbeatScheduled(c, ctl, dir) {
  const check = onController(ctl, heartbeatCronCheckScript(dir));
  if (ctl.kind !== "local" && check.status !== 0) return { unknown: true };
  if (check.stdout?.trim() === "exists") return { how: "cron" };
  const label = heartbeatJob(c);
  if (ctl.kind !== "local" || !fs.existsSync(launchdPlistPath(label))) return {};
  const printed = spawnSync("launchctl", ["print", `gui/${process.getuid()}/${label}`], { encoding: "utf8" });
  // The plist is written when the job is installed (not when it is unchanged), so its age tells a job installed a moment ago from one
  // that went silent: a reinstall leaves the old heartbeat.alive behind for the first minutes.
  let installedMin; try { installedMin = (Date.now() - fs.statSync(launchdPlistPath(label)).mtimeMs) / 60000; } catch { /* no plist time */ }
  return printed.status === 0 ? { how: "launchd", installedMin, lastExit: Number(/last exit code = (-?\d+)/.exec(printed.stdout ?? "")?.[1] ?? 0) } : {};
}
// What doctor and status report. scheduled: cron, launchd, or "external" (it ran in the last minutes although neither is set up:
// the host's own scheduler runs it). state, for a job that is scheduled: "not-yet" (just installed), "never-ran", "silent" (no
// run for a while), "failed" (it starts, but no run got through, or launchd says the last one failed), or "ok" with the time of
// the last run that got through. problem: the sentence for the first four.
function heartbeatStatus(c) {
  if (!heartbeatOn(c)) return { enabled: false, scheduled: null };
  const ctl = controllerHost(c) ?? { kind: "local", name: "local" };
  const dir = heartbeatDir(c);
  const by = c.hosts.controller.heartbeat === "external" ? {} : heartbeatScheduled(c, ctl, dir);
  if (by.unknown) return { enabled: true, scheduled: null, installed: false, unknown: true };
  const started = fileAgeMin(ctl, dir, ["heartbeat.alive"]), seen = fileAgeMin(ctl, dir, ["heartbeat.alive", "heartbeat.known.json"]);
  const ok = fileAgeMin(ctl, dir, ["heartbeat.ok"]), installed = fileAgeMin(ctl, dir, ["heartbeat.mjs"]);
  if ([started, seen, ok, installed].includes(undefined)) return { enabled: true, scheduled: null, installed: false, unknown: true };
  const runs = seen !== null && seen <= HEARTBEAT_SILENT_MIN;
  const scheduled = by.how ?? (runs ? "external" : null);
  let state = null, problem = null;
  if (scheduled && scheduled !== "external") {
    if (seen === null) [state, problem] = installed !== null && installed > HEARTBEAT_SILENT_MIN ? ["never-ran", `it has never run (it was installed ${Math.round(installed)} minutes ago; see heartbeat.log, and run start to schedule it again)`] : ["not-yet", null];
    else if (!runs) [state, problem] = by.installedMin !== undefined && by.installedMin <= HEARTBEAT_SILENT_MIN ? ["not-yet", null] : ["silent", `it has not run for ${Math.round(seen)} minutes (see heartbeat.log; run start to schedule it again)`];
  }
  // Only a copy that writes heartbeat.alive can tell "started" from "got through".
  if (!problem && started !== null && (scheduled || runs) && (ok === null ? started > 1 : ok - started > 2)) [state, problem] = ["failed", `its last run did not get through (it starts but ends in an error or without Orca: see heartbeat.log)`];
  if (!problem && by.lastExit) [state, problem] = ["failed", `its last run failed (exit code ${by.lastExit}; see heartbeat.log, and run start to schedule it again)`];
  if (scheduled && !problem && state !== "not-yet") state = ok === null ? "ok-unknown" : "ok";
  return { enabled: true, scheduled, state, installed: Boolean(scheduled) || onController(ctl, `[ -f "${dir.replace(/^~(?=\/|$)/, "$HOME")}/heartbeat.mjs" ] && echo yes`).stdout?.trim() === "yes", lastRunMin: seen === null ? null : Math.round(seen), lastOkMin: ok === null ? null : Math.round(ok), lastOkAt: ok === null ? null : clock(ok), problem };
}
// Cleanup deletes only with --apply (controller/cleanup.mjs). A project that updated its scripts but kept an older, edited
// CONTROLLER.md calls it without --apply and silently stops cleaning up. Two signs: the installed handbook's own calls, and
// cleanup-pending.json, which a run without --apply leaves when it found something to remove (--apply deletes it).
// cleanup.pendingWarnMinutes (default 30) is how long removable work may wait before this reports it.
// The calls of cleanup.mjs in a handbook that do not clean up: no --apply, and not a call that only looks (--help, or an unbracketed
// --dry; the old handbook's `[--dry]` is an optional flag of a call that is meant to clean up).
const cleanupCallsWithoutApply = (text) => [...String(text).matchAll(/node cleanup\.mjs[^`\n]*/g)].map((m) => m[0].trim()).filter((s) => !/--apply\b|--help\b|(?<!\[)--dry\b/.test(s));
// What happens to an edited handbook (bin/placement.mjs), said the same way wherever one is found outdated.
const EDITED_HANDBOOK = "update keeps a CONTROLLER.md edited in the project, and start keeps one changed in the Controller directory since it installed it (without such a record it installs the new version and saves yours as CONTROLLER.md.backup-<date>). The new version lies in .factory/new/.factory/controller/CONTROLLER.md, and start also puts it beside a kept file as CONTROLLER.md.new";
const CLEANUP_TRAP = `cleanup deletes only with --apply, so this handbook cleans up nothing (every cycle exits with code 3). ${EDITED_HANDBOOK}: merge it, or add --apply to the call, then run start`;
// The handbook of an installation that kept an edited CONTROLLER.md (the new one lies in .factory/new/) may predate the heartbeat's
// inbox and restart scripts: a Controller that does not know `inbox.mjs --done` leaves every inbox line waking it, and one that does
// not know restart.md would not read what a restart left for it.
const HANDBOOK_NEW = [["inbox\\.mjs --done", "reading the inbox with `node inbox.mjs` and `--done`"], ["restart\\.md", "`restart.md` after a restart"], ["cycle\\.mjs end", "ending a cycle with `node cycle.mjs end` (the marker that lets the heartbeat wake an idle Controller whatever Orca says)"]];
const handbookMissing = (text) => HANDBOOK_NEW.filter(([re]) => !new RegExp(re).test(text)).map(([, what]) => what);
const HANDBOOK_NOTE = `if you edited it: ${EDITED_HANDBOOK}: merge it, then run start. Until then every non-empty inbox keeps waking the Controller, a Controller restarted by the heartbeat or by itself would not know what restart.md is, and an idle Controller that Orca reads as busy (a background \`wait.mjs\`) is reached only by the slower pointer`;
// doctor: the Orca on the Controller's host cannot do what a restart needs (`terminal create --keep-open`, controller/restart.mjs).
// Read from `terminal create --help` there (read-only), on the host where the Controller runs, over ssh when it is a remote one.
function orcaRestartNote(c, info) {
  const ctl = controllerHost(c) ?? { kind: "local", name: "local" };
  const o = ctl.kind === "local" ? JSON.stringify(ORCA_BIN) : '"$(command -v orca || command -v orca-ide)"';
  const out = onController(ctl, `${o} terminal create --help 2>&1; echo @@; ${o} --version 2>&1`);
  const [help = "", ver = ""] = String(out.stdout).split("@@\n");
  if (out.status !== 0 || !help.includes("terminal create")) return;   // not installed there or not answering: other lines say so
  if (/--keep-open\b/.test(help)) return;
  const v = ver.match(/\d+(?:\.\d+)+/)?.[0];
  const asks = [`the Controller's restart at ${c.hosts.controller.restart?.contextPercent ?? 50}% context`, ...(c.hosts.controller.hung?.restart === true ? ["hosts.controller.hung.restart"] : [])].join(" and ");
  info(`Orca${v ? ` ${v}` : ""} on ${ctl.name} has no \`terminal create --keep-open\` (it has from ${KEEP_OPEN_FROM}): ${asks} make the new terminal without it, and a terminal Orca could not show (surface background) is revealed with \`terminal focus\`. Its help does not say a terminal closes with the session that made it; if a restart's new Controller ever vanishes with the old one, update Orca to ${KEEP_OPEN_FROM} or newer`);
}
// restart.pending.json in the Controller directory: a restart made a terminal it could not confirm closed (controller/restart.mjs).
// It blocks every further restart until a person has looked in Orca and removed the file.
function restartLeftoverStatus(c) {
  const ctl = controllerHost(c) ?? { kind: "local", name: "local" };
  const dir = heartbeatDir(c).replace(/^~(?=\/|$)/, "$HOME");
  const out = onController(ctl, `f="${dir}/restart.pending.json"; [ -f "$f" ] && { echo present; cat "$f"; }`);
  if (!String(out.stdout).startsWith("present")) return { problem: null };
  let handle; try { handle = JSON.parse(String(out.stdout).slice(7)).handle; } catch { /* damaged file */ }
  return { problem: `a restart left a terminal it could not confirm closed${typeof handle === "string" ? ` (${handle})` : " (no handle known)"}: look in Orca for a second "${c.project.name} · Controller" terminal, close it if it is one, then delete ${heartbeatDir(c)}/restart.pending.json (until then no restart is made)` };
}
function handbookStatus(c) {
  const ctl = controllerHost(c) ?? { kind: "local", name: "local" };
  const dir = heartbeatDir(c).replace(/^~(?=\/|$)/, "$HOME");
  const out = onController(ctl, `f="${dir}/CONTROLLER.md"; if [ -f "$f" ]; then echo present; grep -c 'inbox\\.mjs --done' "$f"; grep -c 'restart\\.md' "$f"; grep -c 'cycle\\.mjs end' "$f"; grep -c 'cycle\\.mjs start' "$f"; else echo absent; fi`);
  if (out.status !== 0 && !out.stdout) return { unknown: true };
  const [state, inbox, restart, cycle, first] = String(out.stdout).trim().split("\n");
  if (state !== "present") return { handbookInstalled: false, missing: [], problem: null, advice: null };
  const missing = [Number(inbox) ? null : HANDBOOK_NEW[0][1], Number(restart) ? null : HANDBOOK_NEW[1][1], Number(cycle) ? null : HANDBOOK_NEW[2][1]].filter(Boolean);
  // Warn-only, unlike HANDBOOK_NEW: a handbook without this still gets its messages from wait.mjs, so nothing fails.
  const advice = Number(first) ? null : "the Controller's CONTROLLER.md does not mention `node cycle.mjs start`, the first act of a cycle (it removes the waiting marker and prints the worker messages not handled yet): the handbook is older than the scripts; compare it with .factory/new/.factory/controller/CONTROLLER.md and merge";
  return { handbookInstalled: true, missing, advice, problem: missing.length ? `the Controller's CONTROLLER.md does not mention ${missing.join(" and ")}: ${HANDBOOK_NOTE}` : null };
}
function cleanupStatus(c) {
  const ctl = controllerHost(c) ?? { kind: "local", name: "local" };
  const dir = heartbeatDir(c).replace(/^~(?=\/|$)/, "$HOME");
  const out = onController(ctl, `cat "${dir}/cleanup-pending.json" 2>/dev/null; echo @@; if [ -f "${dir}/CONTROLLER.md" ]; then echo present; grep -o 'node cleanup\\.mjs[^\`]*' "${dir}/CONTROLLER.md" 2>/dev/null; else echo absent; fi`);
  if (out.status !== 0 && !out.stdout) return { unknown: true };
  const [pendingText = "", callsText = ""] = String(out.stdout).split("@@\n");
  const handbookInstalled = callsText.startsWith("present");
  let since = null, unknownHosts = []; try { const m = JSON.parse(pendingText); since = Date.parse(m.since) || null; unknownHosts = Array.isArray(m.unknown) ? m.unknown : []; } catch {}
  const w = Number(c.cleanup?.pendingWarnMinutes), warn = Number.isFinite(w) && w > 0 ? w : 30, pendingMin = since ? Math.round((Date.now() - since) / 60000) : null;
  const handbookCalls = cleanupCallsWithoutApply(callsText.replace(/^present\n?/, ""));
  const problem = handbookCalls.length ? `the Controller's CONTROLLER.md calls cleanup without --apply (\`${handbookCalls[0]}\`): ${CLEANUP_TRAP}`
    : unknownHosts.length ? `the last cleanup run could not determine the state of ${unknownHosts.join(", ")} (Orca's terminal list did not answer), so nothing was cleaned there and it is not known whether anything waits (exit code 3). It clears when a run can look at every host`
    : pendingMin !== null && pendingMin >= warn ? `removable work has waited ${pendingMin} minutes: cleanup ran without --apply, which removes and releases nothing (exit code 3). Run \`node cleanup.mjs --all --prune-remote --apply\` in the Controller directory, and see the Controller's handbook` : null;
  return { pendingSince: since ? new Date(since).toISOString() : null, pendingMin, warnMin: warn, unknownHosts, handbookInstalled, handbookCalls, problem };
}
function removeHeartbeatJob(c, ctl) {
  const label = heartbeatJob(c), plist = launchdPlistPath(label);
  if (ctl.kind === "local" && fs.existsSync(plist)) {
    spawnSync("launchctl", ["bootout", `gui/${process.getuid()}/${label}`], { encoding: "utf8" });
    fs.rmSync(plist, { force: true });
    say("Heartbeat: opted out, the launchd job was removed");
  }
  if (onController(ctl, heartbeatCronCheckScript(heartbeatDir(c))).stdout?.trim() === "exists") say("Heartbeat: opted out, but a cron line for it is still there: remove it with `crontab -e` (start never edits it away)");
}
function armHeartbeat(c, ctl, dir) {
  if (process.env.FACTORY_SKIP_ORCA === "1" || c.agents.runner !== "orca") return 0;
  if (c.hosts.controller.heartbeat === false) { removeHeartbeatJob(c, ctl); return 0; }
  if (c.hosts.controller.heartbeat === "external") { say("Heartbeat: external (hosts.controller.heartbeat): nothing is scheduled here. `doctor` checks that it runs: node heartbeat.mjs every minute in " + dir); return 0; }
  const where = ctl.kind === "local" ? "" : ` on ${ctl.name}`;
  const optOut = "Or, if you wake the Controller yourself, set hosts.controller.heartbeat to false in factory.config.json.";
  // node's directory on the job's PATH (#22): this process's node here; on an ssh host the one its login finds, when that is a plain path.
  const remoteNode = ctl.kind === "local" ? "" : sh("ssh", [...sshArgsFor(ctl), 'dirname "$(command -v node)" 2>/dev/null']);
  const nodeDir = ctl.kind === "local" ? path.dirname(process.execPath) : /^\/[\w.\/@+-]*$/.test(remoteNode) ? remoteNode : "";
  // A host whose own scheduler already runs it (not cron, not launchd) is no failure: a working installation stays green.
  const age = fileAgeMin(ctl, dir, ["heartbeat.alive", "heartbeat.known.json"]);
  const alreadyRuns = age !== null && age !== undefined && age <= HEARTBEAT_SILENT_MIN;
  const failure = (what, extra) => {
    if (alreadyRuns) { say(`Heartbeat: ${what}, but it ran ${Math.round(age)} min ago, so something else schedules it: left alone. Set hosts.controller.heartbeat to "external" to say so.`); return 0; }
    say(`Heartbeat: ${what}. Without it nothing wakes the Controller from outside. ${extra}\n${optOut}\nA host with neither cron nor launchd: run \`node heartbeat.mjs\` every minute in ${dir} from its own scheduler (systemd timer, supervisor), then set hosts.controller.heartbeat to "external".`);
    return 1;
  };
  if (onController(ctl, heartbeatCronCheckScript(dir)).stdout?.trim() === "exists") {
    // Bring its PATH up to date (node's directory under nvm, #22); an existing line that cannot be edited stays as it is.
    const r = onController(ctl, heartbeatCronScript(dir, c.project.name, nodeDir));
    say(`Heartbeat: already in cron${where}${(r.stdout ?? "").trim() === "updated" ? " (its PATH was brought up to date)" : ""}`);
    return 0;
  }
  if (useLaunchd(ctl)) {
    const label = heartbeatJob(c);
    const orcaFound = spawnSync("sh", ["-c", `command -v ${JSON.stringify(ORCA_BIN)}`], { encoding: "utf8" }).stdout?.trim();
    const r = installLaunchAgent(label, heartbeatPlist(path.resolve(expandHome(dir)), c.project.name, process.execPath, os.homedir(), orcaFound?.startsWith("/") ? path.dirname(orcaFound) : ""));
    if (r.status === 0) { say("Heartbeat: scheduled with launchd, every minute"); return 0; }
    return failure(`could not schedule it with launchd (${(r.stderr || r.error?.message || "").trim().slice(0, 200)})`, `Make ${launchdPlistPath(label).replace(os.homedir(), "~")} writable, and check that launchctl works in a login session of this user (a session without the desktop, such as plain ssh, has no \`gui/\` domain), then run start again.`);
  }
  const script = heartbeatCronScript(dir, c.project.name, nodeDir);
  const r = onController(ctl, script);
  const out = (r.stdout ?? "").trim();
  if (out === "added" || out === "updated" || out === "exists") { say(`Heartbeat: cron line ${out === "exists" ? "already there" : out}${where}`); return 0; }
  const none = r.status === 127 || /not found/i.test(r.stderr ?? "");
  return failure(`could not add the cron line (${none ? "no crontab on this host" : (r.stderr || "").trim().slice(0, 200)})`, `Run this on the Controller's host, then start again:\n${script}`);
}

// Names the Front agent's own terminal and, if its name is still automatic, its sidebar entry (docs/orca.md, "Naming").
function nameFrontAgent(c) {
  const handle = process.env.ORCA_TERMINAL_HANDLE;
  if (!handle || process.env.FACTORY_SKIP_ORCA === "1" || c.agents.runner !== "orca") return;
  const name = `${c.project.name} · Front Agent`;
  for (const sub of ["rename", "set-pane-title"]) spawnSync(ORCA_BIN, ["terminal", sub, "--terminal", handle, "--title", name, "--json"], { encoding: "utf8" });
  const shown = spawnSync(ORCA_BIN, ["worktree", "show", "--worktree", `path:${cwd}`, "--json"], { encoding: "utf8" });
  if (/"displayNameMode":\s*"automatic"/.test(shown.stdout ?? "")) spawnSync(ORCA_BIN, ["worktree", "set", "--worktree", `path:${cwd}`, "--display-name", name, "--json"], { encoding: "utf8" });
}

// Sets everything up that the Front agent needs to hand over to the Controller: user-level skills, the bundles,
// the gate, the load log and the Controller's own agent session in an Orca terminal. Idempotent.
// The status watch runs on a schedule, outside any session: it needs no agent to start it and works with whichever agent is
// in front. launchd on macOS, cron elsewhere. Like the heartbeat, a schedule that fails is reported and stops nothing.
function scheduleStatusWatch(c, frontAgentDir) {
  if ((process.env.FACTORY_SCHEDULER ?? (process.platform === "darwin" ? "launchd" : "cron")) !== "launchd") return spawnSync("sh", ["-c", statusWatchCronScript(frontAgentDir, c.project.name, path.dirname(process.execPath))], { encoding: "utf8" });
  return installLaunchAgent(statusWatchLabel(c.project.name), statusWatchPlist(frontAgentDir, c.project.name, process.execPath, os.homedir()));
}
// Writes the job's plist and (re)loads it; a failure is returned, never thrown.
function installLaunchAgent(label, text) {
  const domain = `gui/${process.getuid()}`;
  const plist = path.join(os.homedir(), "Library/LaunchAgents", `${label}.plist`);
  try {
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, text);
  } catch (error) { return { status: 1, stderr: error.message }; }
  spawnSync("launchctl", ["bootout", `${domain}/${label}`], { encoding: "utf8" });
  // A run that is still ending can make the first attempt fail.
  let r;
  for (let attempt = 0; attempt < 5; attempt++) {
    r = spawnSync("launchctl", ["bootstrap", domain, plist], { encoding: "utf8" });
    if (r.status === 0) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
  return r;
}
// hosts.frontAgent.kind: "terminal" (the default) or "orca-bot". A bot is woken by an Orca automation, not by statuswatch.mjs.
const frontKind = (c) => c?.hosts?.frontAgent?.kind ?? "terminal";
const watchRequired = (c) => frontKind(c) === "terminal" && c.agents.runner === "orca" && process.env.FACTORY_SKIP_ORCA !== "1" && c.hosts.frontAgent?.statusWatch !== false;

// --- the bot Front agent -----------------------------------------------------------------------------
// One watch directory and one automation per bot, shared by every project that names the bot.
const botSlug = (name) => `${String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "bot"}-${hash(String(name)).slice(0, 6)}`;
const botWatchDir = (bot) => path.join(os.homedir(), "front-agent", ".bots", botSlug(bot));
const botAutomationName = (bot) => `agentic-factory watch · ${bot}`;
const orcaJson = (...a) => { try { return JSON.parse(sh(ORCA_BIN, [...a, "--json"], { timeout: 20000 })); } catch { return null; } };
// The bot by name (as `orca bot list` shows it) and its watch automation; null where Orca could not be asked.
function findBot(name) {
  const bots = orcaJson("bot", "list")?.result?.bots;
  if (!Array.isArray(bots)) return { reachable: false, bot: null };
  return { reachable: true, bot: bots.find((b) => b.name === name) ?? bots.find((b) => String(b.name).toLowerCase() === String(name).toLowerCase()) ?? null };
}
function findBotAutomation(bot) {
  const list = orcaJson("automations", "list")?.result?.automations;
  if (!Array.isArray(list)) return undefined;
  const dir = botWatchDir(bot.name);
  return list.find((a) => a.bot?.botId === bot.id && (a.name === botAutomationName(bot.name) || String(a.precheck?.command ?? "").includes(dir))) ?? null;
}
function botWatchStatus(c) {
  const name = c.hosts.frontAgent?.bot;
  const out = { bot: name || null, botExists: false, watchAutomation: false };
  if (!name || process.env.FACTORY_SKIP_ORCA === "1" || c.agents.runner !== "orca") return out;
  const { bot } = findBot(name);
  out.botExists = Boolean(bot);
  out.watchAutomation = Boolean(bot && findBotAutomation(bot));
  return out;
}
const botAutomationPrompt = (dir) => `agentic-factory watch: the precheck found news for one or more projects. Read ${path.join(dir, "wake.md")} first: it names each project, the rules file to follow and what changed (the watched projects are listed in ${path.join(dir, "projects.json")}). For each project named there, follow its rules file: read the Controller's status.md, put every new question for the human on an item as Needs you and also as plain text in this chat, answer "Needs front agent" items yourself only when recorded decisions cover them, and report problems in a few lines. Report only what is new.`;

// start, for a bot: the watch directory with the precheck, this project in its list, and one automation for the bot.
function armBotWatch(c, frontAgentDir) {
  const name = c.hosts.frontAgent?.bot;
  if (!name) { say("Front agent bot: hosts.frontAgent.kind is orca-bot, but hosts.frontAgent.bot names no bot. Set it in factory.config.json, run update, then start again."); return 1; }
  const dir = botWatchDir(name);
  // The precheck and the modules it imports come from one bundle; a bundle from an older factory lacks some of them.
  const files = ["cli.mjs", "hosts.mjs", "botwatch.mjs"], missing = files.filter((f) => !fs.existsSync(path.join(frontAgentDir, f)));
  if (missing.length) { say(`Front agent bot: the Front agent bundle has no ${missing.join(", ")}; it is older than this factory. Run \`agentic-factory update\`, then start again. The bot watch was not changed.`); return 1; }
  // Look the bot up before anything is created: a bot that does not exist leaves no watch directory and no entry in projects.json.
  const lookup = process.env.FACTORY_SKIP_ORCA === "1" || c.agents.runner !== "orca" ? null : findBot(name);
  if (lookup && !lookup.bot) { say(`Bot watch: ${lookup.reachable ? `Orca has no bot named "${name}" on this machine (\`${ORCA_BIN} bot list\`)` : "Orca did not answer `bot list`"}. Nothing was created. Create the bot in Orca first (a bot proposes one with \`${ORCA_BIN} bot create --offer\`, the owner accepts it), give its SOUL.md the line "For each agentic-factory project, follow ~/front-agent/<project>/FRONT_BOT.md", then run start again.`); return 1; }
  fs.mkdirSync(dir, { recursive: true });
  // The directory is shared by every project that names the bot and Orca reads it every 5 minutes: whole files, never half of one.
  // Dependencies first, so a precheck that runs in between finds the modules it imports.
  for (const f of files) writeFileAtomic(path.join(dir, f), fs.readFileSync(path.join(frontAgentDir, f), "utf8"), 0o644);
  // Orca runs the precheck without this session's PATH; under nvm and the like node is on no fixed path.
  // A precheck that fails (an error on stderr) wakes the bot once per distinct error with the error in wake.md, so a
  // broken watch is never silent; "no news" exits 1 without output and stays quiet.
  writeFileAtomic(path.join(dir, "botwatch.sh"), [
    "#!/bin/sh",
    `PATH=${JSON.stringify(`${path.dirname(process.execPath)}:${os.homedir()}/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin`)}`,
    "export PATH",
    'cd "$(dirname "$0")" || exit 1',
    "node botwatch.mjs 2> botwatch.err; s=$?",
    'if [ "$s" -ne 0 ] && [ -s botwatch.err ]; then',
    "  cmp -s botwatch.err botwatch.err.last && exit \"$s\"",
    "  cp botwatch.err botwatch.err.last",
    `  { printf '# The bot watch precheck failed (exit %s)\\n\\n' "$s"; cat botwatch.err; printf '\\nTell the human. In each watched project, run agentic-factory update, then agentic-factory start.\\n'; } > wake.md`,
    "  exit 0",
    "fi",
    "rm -f botwatch.err.last",
    'exit "$s"',
    "",
  ].join("\n"), 0o755);
  const listFile = path.join(dir, "projects.json");
  let projects = [];
  // Two projects starting at the same moment must not drop each other's entry: read, change and write under one lock.
  withLock(listFile, () => {
    try { projects = JSON.parse(fs.readFileSync(listFile, "utf8")); } catch {}
    if (!Array.isArray(projects)) projects = [];
    projects = [...projects.filter((p) => p?.name !== c.project.name), { name: c.project.name, dir: frontAgentDir, projectDir: cwd }];
    writeFileAtomic(listFile, JSON.stringify(projects, null, 2) + "\n");
  });
  say(`Front agent bot "${name}": watches ${projects.map((p) => p.name).join(", ")} (${dir.replace(os.homedir(), "~")})`);
  if (process.env.FACTORY_SKIP_ORCA === "1" || c.agents.runner !== "orca") { say(`Bot watch: create the automation in Orca for the bot "${name}": every 5 minutes, precheck sh ${path.join(dir, "botwatch.sh")}`); return 0; }
  const { bot } = lookup;
  const existing = findBotAutomation(bot);
  if (existing) { say(`Bot watch: automation "${existing.name}" already exists for "${bot.name}"; this project is in its list`); return 0; }
  if (existing === undefined) { say("Bot watch: Orca did not answer `automations list`; nothing was created, run start again."); return 1; }
  const r = spawnSync(ORCA_BIN, ["automations", "create", "--name", botAutomationName(bot.name), "--bot", bot.name, "--trigger", "*/5 * * * *", "--runs-in", "chat", "--results-to", "chat", "--precheck", `sh ${JSON.stringify(path.join(dir, "botwatch.sh"))}`, "--precheck-timeout", "60", "--prompt", botAutomationPrompt(dir), "--json"], { encoding: "utf8" });
  if (r.status === 0 && /"ok":\s*true/.test(r.stdout)) { say(`Bot watch: automation "${botAutomationName(bot.name)}" created, every 5 minutes; it wakes the bot only when the precheck finds news`); return 0; }
  say(`Bot watch: Orca could not create the automation (${(r.stderr || r.stdout || "").trim().slice(0, 200)}).`);
  return 1;
}
const readWatchProblem = (c) => { try { return fs.readFileSync(path.join(os.homedir(), "front-agent", c.project.name, "statuswatch.problem"), "utf8").trim(); } catch { return ""; } };
const statusWatchRuns = (c) => { try { return Date.now() - fs.statSync(path.join(os.homedir(), "front-agent", c.project.name, "statuswatch.alive")).mtimeMs < 11 * 60_000; } catch { return false; } };
function armStatusWatch(c, frontAgentDir) {
  // Cron has none of this session's environment. Under WSL, Orca's command comes from ORCA_CLI_COMMAND, so it is recorded here.
  // Inside an Orca terminal, its command is found through a PATH that cron does not have, so the full path is recorded.
  const orcaFound = spawnSync("sh", ["-c", `command -v ${JSON.stringify(ORCA_BIN)}`], { encoding: "utf8" }).stdout?.trim();
  const orcaCommand = orcaFound?.startsWith("/") ? orcaFound : process.env.ORCA_CLI_BIN_DIR ? path.join(process.env.ORCA_CLI_BIN_DIR, ORCA_BIN) : ORCA_BIN;
  writeFileAtomic(path.join(frontAgentDir, "front-agent.json"), JSON.stringify({ projectDir: cwd, handle: process.env.ORCA_TERMINAL_HANDLE ?? null, orcaCommand }, null, 2) + "\n");
  // Opted out, or a bot took over: a job from before must not go on alerting without any hint.
  const oldPlist = path.join(os.homedir(), "Library/LaunchAgents", `${statusWatchLabel(c.project.name)}.plist`);
  if ((c.hosts.frontAgent?.statusWatch === false || frontKind(c) !== "terminal") && process.env.FACTORY_SKIP_ORCA !== "1" && fs.existsSync(oldPlist)) { spawnSync("launchctl", ["bootout", `gui/${process.getuid()}/${statusWatchLabel(c.project.name)}`], { encoding: "utf8" }); fs.rmSync(oldPlist, { force: true }); }
  if (!watchRequired(c)) return;
  const r = scheduleStatusWatch(c, frontAgentDir);
  if (r.status !== 0) { say(`Status watch: could not schedule it (${(r.stderr || r.error?.message || "").trim().slice(0, 200)}). Without it, finished work and open questions do not reach the Front agent. Fix the scheduler, or set hosts.frontAgent.statusWatch to false in factory.config.json if nobody works in front here, and run start again.`); return; }
  // At once, not in up to 5 minutes. Detached, because it can wait for the Controller and for an idle terminal.
  const log = fs.openSync(path.join(frontAgentDir, "statuswatch.log"), "a");
  spawn("node", ["statuswatch.mjs"], { cwd: frontAgentDir, detached: true, stdio: ["ignore", log, log] }).unref();
  say("Status watch: scheduled, every 5 minutes");
}

// Claude Code asks this once for a new directory and does nothing until it is answered. start cannot answer it:
// Orca's text send did not select the option in a real run.
const TRUST_HINT = "The agent may ask in that terminal whether you trust the Controller's folder (Claude Code does this on its first start) or for permissions: answer it there yourself, in Orca (pick the \"Yes\" option with the arrow keys and Enter; a typed number does not select it). Until then the Controller does nothing; the heartbeat does not type into it before it has written its first status.md.";

async function start() {
  const c = readConfig();
  if (!c || !isAdopted()) { say("Not initialised: run init first (the Front agent does this as a conversation)."); process.exit(1); }
  if (!fs.existsSync(".factory/controller/CONTROLLER.md") || !fs.existsSync(".factory/front-agent/FRONT_AGENT.md") || (minimal(c) && !fs.existsSync(".factory/standard/standard.json"))) { say("Bundles missing (a fresh clone): regenerating them from factory.config.json."); await initNonInteractiveRefresh(); }
  say("\nUser-level skills:"); installSkills();
  const fa = path.join(os.homedir(), "front-agent", c.project.name);
  fs.mkdirSync(fa, { recursive: true });
  let failed = 0;
  // statuswatch and botwatch run from here on a schedule: whole files only. A file changed in this directory stays, the new one lands beside it.
  const front = placeBundle({ host: { kind: "local", name: "local" }, dir: fa, bundle: ".factory/front-agent", apply: true, read: ["factory.config.json"] });
  stopIfBroken(front, { kind: "local" }, fa.replace(os.homedir(), "~"));
  say(`\nFront agent bundle: ${fa.replace(os.homedir(), "~")}`);
  if (front.unreachable || front.error) { failed++; say(`  could not place the Front agent bundle (${front.error ?? "its directory could not be read"}); the status watch below runs what is there.`); }
  else { front.bundleDir = ".factory/front-agent"; sayKept(front, { kind: "local" }, fa.replace(os.homedir(), "~"), true); }
  armStatusWatch(c, fa);
  if (!["terminal", "orca-bot"].includes(frontKind(c))) { failed++; say(`Front agent: hosts.frontAgent.kind is "${frontKind(c)}"; it must be "terminal" or "orca-bot".`); }
  if (frontKind(c) === "orca-bot") failed += armBotWatch(c, fa);
  const ctl = controllerHost(c) ?? { kind: "local", name: "local" };
  laptopNote(c);
  const dir = c.hosts.controller.controllerDir ?? "~/controller";
  const session = controllerSession({ dir, project: c.project.name, agent: c.agents.default, args: c.agents.controllerArgs });
  const title = controllerTitle(c);
  if (minimal(c)) {
    say("\nStandard:"); if (!installStandard()) failed++;
    failed += installStandardOnRemotes(c);
  }
  // A host can run one Controller per project, each in its own controllerDir. Never overwrite another project's.
  const present = ctl.kind === "local" ? (fs.existsSync(path.join(expandHome(dir), "factory.config.json")) ? fs.readFileSync(path.join(expandHome(dir), "factory.config.json"), "utf8") : "") : sh("ssh", [...sshArgsFor(ctl), `cat ${dir}/factory.config.json 2>/dev/null`]);
  const owner = (() => { try { return JSON.parse(present).project?.name; } catch { return undefined; } })();
  if (owner && owner !== c.project.name) { say(`Controller directory ${dir}${ctl.kind === "local" ? "" : ` on ${ctl.name}`} belongs to the project ${owner}. Set hosts.controller.controllerDir in factory.config.json to a directory of its own (for example ~/controller-${c.project.name}), run \`agentic-factory update\`, then start again. Nothing was copied.`); process.exit(1); }
  // A Controller bundle that could not be placed (locally, or a remote copy that failed part way): nothing is armed or started on top of it.
  let controllerPlaced = true;
  if (ctl.kind === "local") {
    const d = expandHome(dir);
    fs.mkdirSync(d, { recursive: true });
    const placed = placeBundle({ host: ctl, dir, bundle: ".factory/controller", apply: true, read: ["CONTROLLER.md", "factory.config.json"] });
    stopIfBroken(placed, ctl, dir);
    placed.bundleDir = ".factory/controller";
    if (placed.unreachable || placed.error) { failed++; controllerPlaced = false; say(`Controller bundle: could not place it in ${dir} (${placed.error ?? "the directory could not be read"}). ${placeFailed(placed)}`); }
    else {
      say(`Controller bundle: ${dir}${ctl.here ? ` (${ctl.name}, this machine)` : ""}`);
      sayKept(placed, ctl, dir, true);
      warnCleanupTrap(`${dir}/CONTROLLER.md`, placed.kept.some((k) => k.rel === "CONTROLLER.md") ? placed.texts["CONTROLLER.md"] : placed.files.get("CONTROLLER.md")?.toString("utf8"));
    }
    say(`Gate: ${dir}/gate (this project's own; the shared ~/.local/bin/gate is neither used nor touched)`);
    const loadlog = path.join(d, "loadlog.sh");
    // A logger of this directory that was started without the project name writes untagged lines for as long as it runs: it goes.
    const loggers = sh("ps", ["-ax", "-o", "pid=,command="]).split("\n").map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).map((m) => m && { pid: Number(m[1]), cmd: new RegExp(`^(?:\\S*/)?bash\\s+${loadlog.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s+(\\S.*))?$`).exec(m[2].trim()) }).filter((m) => m?.cmd).map((m) => ({ pid: m.pid, tagged: Boolean(m.cmd[1]) }));
    for (const l of loggers.filter((l) => !l.tagged)) try { process.kill(l.pid); } catch {}
    if (loggers.some((l) => l.tagged)) say("Load log: already running");
    else { spawn("bash", [loadlog, c.project.name], { cwd: d, detached: true, stdio: "ignore" }).unref(); say(`Load log: started (~/load.log, each line ends in project=${c.project.name})`); }
    // Optional: only for the tools found here, and a grant that cannot be written never fails start.
    const readable = [cwd, ctl.projectDir ?? (ctl.projectsDir ? path.join(ctl.projectsDir, c.project.name) : ""), ctl.workspacesDir ? `${ctl.workspacesDir}/${c.project.name}` : ""].filter(Boolean).map((p) => path.resolve(expandHome(p)));
    for (const line of applyReadGrants({ home: os.homedir(), paths: readable, controllerDir: d })) say(`Read access: ${line}`);
  } else {
    // One logger per Controller directory, not one per host. The trailing space is the project argument: a logger from before it was
    // passed (started as "bash loadlog.sh" in this directory, writing untagged lines) is stopped, found by its working directory (Linux).
    const remoteDir = dir, remoteLoadlog = `${dir.replace(/^~(?=\/|$)/, "$HOME")}/loadlog.sh`, quoted = `'${c.project.name.replace(/'/g, "'\\''")}'`;
    const placed = placeBundle({ host: ctl, dir: remoteDir, bundle: ".factory/controller", apply: true, read: ["CONTROLLER.md", "factory.config.json"] });
    stopIfBroken(placed, ctl, remoteDir);
    placed.bundleDir = ".factory/controller";
    if (placed.unreachable) { failed++; say(`Controller bundle: copy to ${ctl.name} failed: could not look at ${remoteDir} there (no answer over ssh, or no node), so nothing was copied.${selfHint(ctl, c)}`); }
    else if (placed.error) { failed++; if (placed.copying) controllerPlaced = false; say(`Controller bundle: copy to ${ctl.name} failed: ${placed.error}. ${placeFailed(placed)}`); }
    else {
      say(`Controller bundle: ${ctl.name}:${remoteDir}`);
      sayKept(placed, ctl, remoteDir, true);
      const s = spawnSync("ssh", [...sshArgsFor(ctl), `for s in ${remoteDir}/skills/*; do n=$(basename "$s"); for t in ~/.claude/skills ~/.agents/skills; do mkdir -p "$t"; [ -e "$t/$n" ] || cp -R "$s" "$t/"; done; done; for p in $(pgrep -f "[b]ash loadlog.sh$" 2>/dev/null); do [ "$(readlink /proc/$p/cwd 2>/dev/null)" = "$(cd ${remoteDir} && pwd)" ] && kill $p; done; pgrep -f "[b]ash ${remoteLoadlog} " >/dev/null || (cd ${remoteDir} && nohup bash ${remoteLoadlog} ${quoted} >/dev/null 2>&1 &); echo ok`], { encoding: "utf8" });
      // The same check on the handbook as it now lies on the Controller's host: the kept one when the project changed it there.
      warnCleanupTrap(`${ctl.name}:${remoteDir}/CONTROLLER.md`, placed.kept.some((k) => k.rel === "CONTROLLER.md") ? placed.texts["CONTROLLER.md"] : placed.files.get("CONTROLLER.md")?.toString("utf8"));
      s.stdout?.trim().endsWith("ok") ? say(`User-level skills and load log on ${ctl.name}: ok`) : (failed++, say(`User-level skills or load log on ${ctl.name} failed: ${(s.stderr || "").trim().slice(0, 200)}`));
    }
  }
  // Gates run on every other worker host too (its workers, its waves; capacity.mjs writes its slots there): the project's gate goes
  // with them, the same files in the same directory, written by rsync (temporary file and rename).
  for (const h of hostsOf(c).filter((h) => (h.kind === "remote" || h.here) && h.name !== c.hosts.controller.host)) {
    const mk = h.here ? { status: 0 } : spawnSync("ssh", [...sshArgsFor(h), `mkdir -p ${dir}`], { encoding: "utf8" });
    const gate = mk.status === 0 ? placeBundle({ host: h, dir, bundle: ".factory/controller", only: ["gate", "gate.mjs", "factory.config.json"], apply: true, read: ["factory.config.json"] }) : { error: (mk.stderr || "").trim().slice(0, 200) };
    stopIfBroken(gate, h, dir);
    gate.bundleDir = ".factory/controller";
    if (!gate.unreachable && !gate.error) { say(`Gate on ${h.name}: ${dir}/gate (this project's own)`); sayKept(gate, h, dir, true); }
    else { failed++; say(`Gate on ${h.name}: could not copy it to ${dir} (${gate.error ?? "no answer"}). Gates run there too, so this start failed.`); }
  }
  if (controllerPlaced) failed += armHeartbeat(c, ctl, dir);
  // Running `start` is somebody looking at the project: a Controller restarted automatically after a hang may be restarted once more
  // if it hangs again, so the heartbeat's record of that restart (and of a hang in progress) is cleared here and nowhere else.
  try { if (ctl.kind === "local") fs.rmSync(path.join(expandHome(dir), "heartbeat.hung.json"), { force: true }); else spawnSync("ssh", [...sshArgsFor(ctl), `rm -f ${dir}/heartbeat.hung.json`], { encoding: "utf8" }); } catch { /* a later start clears it */ }
  // The Controller's own agent session, in an Orca terminal so the Front agent can read it and send it text.
  const located = controllerTerminal(c);
  const running = located?.terminal;
  // Record what Orca's list confirms; a record that is no longer a confirmed Controller goes, so start repairs it.
  // A record is only ever made from the receipt of the create below; one that is gone, orphaned or elsewhere is dropped here.
  if (recordedHandle(c).handle && located?.record === "invalid") dropRecordedHandle(c, ctl);
  // Never a second Controller next to one that exists, or may exist: say what was found instead.
  if (!controllerPlaced) say("Heartbeat and Controller session: neither armed nor started, because the Controller bundle could not be placed. What already runs there is left as it is.");
  else if (!running && located?.ambiguous.length) { failed++; say(`Controller session: ${located.ambiguous.length} terminals (${located.ambiguous.map((t) => t.handle).join(", ")}) run an agent in this project and none is recorded as the Controller, so none is started. Close the extra ones, then run start again.`); }
  else if (!running && located?.unconfirmed.length) { failed++; say(`Controller session: a terminal named "${String(located.unconfirmed[0].title ?? located.unconfirmed[0].paneTitle).slice(0, 60)}" (${located.unconfirmed[0].handle}) may be the Controller, but Orca does not show an agent running in this project there, so a second one is not started. Close it or fix it, then run start again.`); }
  else if (running) { say(`Controller session: already running (Orca terminal "${title}")`); }
  else if (process.env.FACTORY_SKIP_ORCA === "1" || c.agents.runner !== "orca") say(`Controller session: start it in a terminal${ctl.kind === "local" ? "" : ` on ${ctl.name}`}:\n  ${session}`);
  else {
    // Agent sessions in the project's checkout are never taken for the Controller, so a new one is opened; if one of them is an
    // old Controller whose CLI rewrote its name, two now work on one project. Say so instead of leaving it to be found.
    if (located?.unnamed.length) say(`Controller session: ${located.unnamed.length} other agent session${located.unnamed.length > 1 ? "s" : ""} (${located.unnamed.map((t) => t.handle).join(", ")}) already run${located.unnamed.length > 1 ? "" : "s"} in this project's checkout and none is named or recorded as the Controller. A new Controller is opened; if one of them is an earlier Controller, close it.`);
    const remoteHome = ctl.kind === "remote" ? sh("ssh", [...sshArgsFor(ctl), 'printf "%s\\n" "$HOME"']) : "";
    const remotePath = ctl.projectDir ?? `${ctl.projectsDir}/${c.project.name}`;
    if (ctl.kind === "remote" && (!ctl.orcaEnvironment || !remoteHome.startsWith("/") || (!remotePath.startsWith("/") && !/^~(?:\/|$)/.test(remotePath)))) { failed++; say(`Controller session: set hosts.workers[].orcaEnvironment to the saved Orca environment name and configure an absolute or ~/ remote project path; ensure ssh can resolve the remote home. Start it by hand:\n  ${session}`); }
    else {
    // On this machine as a configured remote host, the Controller lives in that host's own clone (not in whatever worktree start ran in).
    const sessionDir = ctl.here && fs.existsSync(path.join(cloneDir(ctl, c), ".git")) ? fs.realpathSync(cloneDir(ctl, c)) : cwd;
    const where = ctl.kind === "local" ? ["--worktree", `path:${sessionDir}`] : ["--environment", ctl.orcaEnvironment, "--worktree", `path:${path.posix.resolve(remotePath.replace(/^~(?=\/|$)/, remoteHome))}`];
    const r = spawnSync(ORCA_BIN, createArgs({ where, title, session }), { encoding: "utf8" });
    if (r.status === 0 && /"ok":\s*true/.test(r.stdout)) {
      const created = createdHandle(r.stdout);   // without a handle the Controller's name finds it
      if (created) recordHandle(c, ctl, created, ctl.kind === "local" ? sessionDir : path.posix.resolve(remotePath.replace(/^~(?=\/|$)/, remoteHome)));
      // A terminal Orca made without showing it ("surface": "background") is there but not discoverable until it is focused.
      // `focus` is what Orca 1.4.x calls it; a newer Orca names it `switch`.
      if (created && /"surface":\s*"background"/.test(r.stdout)) for (const sub of ["focus", "switch"]) if (/"ok":\s*true/.test(spawnSync(ORCA_BIN, ["terminal", sub, "--terminal", created, ...(ctl.kind === "local" ? [] : ["--environment", ctl.orcaEnvironment]), "--json"], { encoding: "utf8" }).stdout ?? "")) break;
      say(`Controller session: started (Orca terminal "${title}"). ${TRUST_HINT}`);
    }
    else { failed++; say(`Controller session: Orca could not create the terminal (${(r.stderr || r.stdout || "").trim().slice(0, 200)}). Start it by hand:\n  ${session}`); }
    }
  }
  if (frontKind(c) === "terminal") nameFrontAgent(c);
  say(failed ? `\n${failed} step(s) failed; fix them and run start again.` : "\nStarted. `status` shows the phase and the next step.");
  process.exit(failed ? 1 : 0);
}

const commands = { init, update, doctor, selfcheck, status, start, deviate, "install-skills": installSkills, "this-machine": thisMachine };
if (!commands[cmd]) {
  const known = !cmd || cmd === "--help" || cmd === "-h";
  if (!known) console.error(`agentic-factory: unknown command ${JSON.stringify(cmd)}`);
  say(`agentic-factory ${PKG.version}\n${Object.entries(USAGE).map(([c, [a, what]]) => `  ${`${c}${c === "deviate" ? ` ${a}` : ""}`.padEnd(15)} ${what}`).join("\n")}\nFlags: --yes (take defaults). \`agentic-factory <command> --help\` shows a command's arguments.\n\nUsually you run none of this yourself: start an agent in your project with\n  claude "Read ${path.join(ROOT, "START.md").replace(os.homedir(), "~")} and set up this project."`);
  process.exit(known ? 0 : 2);
}
await commands[cmd]();
