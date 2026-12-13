# The workflow: how software is built with this factory

_Placeholders in `{{…}}` are filled in by `init`; the rendered copy is your project's `docs/dev-workflow.md`._

**For:** people who want to understand how a project built with agentic-factory works, including third parties without prior knowledge.
**Binding for the agents** in a project are its `AGENTS.md`, `docs/coordinator.md` (rules and decision history), `docs/review-protocol.md` and `docs/architect-protocol.md`. This document summarises them and must agree with them.

## At a glance

A project is built by a small **agentic factory**:

- **The human** says what is needed, tests and decides. They talk to exactly one agent, the **Front agent**.
- The **Controller** runs unattended on a server. It distributes work to many **workers** (AI agents), schedules checks and brings finished work to `main`, at night too.
- **Quality comes from back pressure.** Nobody accepts their own work. Every change is checked by an independent Tester. Git technically refuses unreviewed code on `main`.

```mermaid
flowchart LR
  H[Human] <--> F[Front agent<br/>human's machine]
  F -- orders, answers<br/>inbox.md --> C[Controller<br/>server]
  C -- status<br/>status.md --> F
  C --> W1[Developer]
  C --> W2[Tester]
  C --> W3[Architect]
  C --> W4[Auditor / Retro]
  C --> M[(main)]
  M --> P[Preview on the<br/>human's machine]
  P --> H
```

## Roles

| Role | Who / where | Does | Never does |
|---|---|---|---|
| **Human** | the owner | goals and priorities, accepts on the preview (their own machine, their own environment; automated tests never use real data), decides level-3 architecture and everything that touches real external systems or real data | – |
| **Front agent** | agent session on the human's machine, or an Orca bot there (`hosts.frontAgent.kind: orca-bot`) | the only contact for the human. Takes wishes and test findings, turns them into tickets and specs, runs the outside-in stages, asks decisions one at a time, reports the status as a table, writes the morning handover | steer workers itself; burden the human with the workers' back-and-forth |
| **Controller** | agent session on the server, unattended | starts and steers all workers, schedules tests, reviews and waves, detects stuck workers, cleans up, writes a status after every cycle | talk to the human directly; take level-3, ADR or product decisions |
| **Developer** | worker (Codex, Claude Code or Pi) | builds exactly one task, test-first, on its own branch | push to `main`, weaken tests |
| **Tester** | worker, never the Developer of the task | checks independently against the spec, runs the full suites, writes findings with a verdict | change code |
| **Architect** | worker | checks specs before the build and the implementation afterwards against the architecture | change code; decide level 3 |
| **Auditor / Retro** | worker, read-only | evaluates where the factory loses time or makes mistakes and proposes improvements | change anything |

Workers are named by task and role, for example `T22-S5 · Worker Developer`. All naming rules are in [Orca](orca.md#naming).

## Outside-in

New features are built **from the outside in**. Nothing is built until the surface, the data and the logic are agreed with the human. Details: [outside-in.md](outside-in.md).

| Stage | Produced | Tools | Human signs off |
|---|---|---|---|
| **1. Surface** | design drafts, then a clickable **front-end fake** with invented data and dummy actions | design MCP, `prototype` | how it looks and behaves |
| **2. Interfaces** | the data in and out, made visible on the fake | the fake | which data flows where |
| **3. Logic** | the flow in words and as a diagram | `grilling`, `wayfinder` | how the system decides |
| **4. Build** | spec, tickets, each ticket **sharpened** and marked ready ([below](#sharpen-the-ticket)), then Architect, Developer, Tester, wave | `to-spec`, `to-tickets`, `grill-with-docs`, Controller | the answers to open questions; acceptance on the preview |

Stages 1–3 happen with the human during the day; the Controller builds only what is signed off. Defects in already agreed behaviour go straight to the build. Design exports land in `design/<feature>/` in the repo so workers never need the design tool.

**Design lane:** when the human asks for it, the Front agent shapes one surface directly on a branch while the human reviews on a separate port. Look first; tests, review and gate follow as a hardening ticket for the Controller, and the branch reaches `main` only through them. Details: [outside-in.md](outside-in.md#the-design-lane-shaping-the-real-surface-together).

## Sharpen the ticket

A ticket reaches `ready` only through the Front agent's assessment. Many projects start with a coarse overall specification and a backlog derived from it (in the repo, in GitHub issues, or copied from an outside tracker); the new-feature path above does not apply to them, and a gap in such a ticket would otherwise surface late and expensively: at the Architect (`change-spec`), at the Developer (a stop with a question), in review rounds, or as a "Needs human" question in the unattended night, when it could have been settled by day in conversation. So before a ticket is marked ready, the Front agent goes through it with `grill-with-docs` against the overall specification, the code and `GLOSSARY.md`/ADRs.

**Any origin.** The factory has no connection to outside trackers: it neither reads nor writes one. A ticket that lives in an outside tracker is brought into the project's ticket form first: the human gives the Front agent its text (a paste or an export), the Front agent writes it as a ticket of the project (`docs/tasks/T<n>-*.md` or a GitHub issue), names the origin in `Origin:` and keeps the original wording under References. Nothing is synchronised back; the outside copy is the human's to update. From then on it is sharpened like any other ticket.

**The assessment** answers three questions and ends in exactly one outcome:

1. *Is the ticket sharp enough as written?* Judged by what a Developer and a Tester need: can each acceptance criterion be checked, are the limits and the interfaces with their states (empty, ambiguous, error) stated, is a term ambiguous against the glossary, does the ticket contradict the overall specification or another ticket.
2. *Which gaps can the Front agent close itself, from context?* From the places the project names under `context.sources` in `factory.config.json` (the overall specification, other documents, material of a predecessor project or earlier system; the factory assumes no layout, the project states it once), from `GLOSSARY.md`, the ADRs and the code. What it closes this way it writes into the ticket with the source. Whatever it inferred rather than read is an `Assumption:` (the rule of `docs/coordinator.md`). It may make an assumption alone when the sources leave one reading and the question is one of precision (a field name the specification implies, the default the code already uses, the order of a list, wording). It never makes one alone when it is a product decision, a cost, a level-3 architecture question, a step that touches a real external system or the human's real data, or when it contradicts a source or two sources contradict each other: that is a question.
3. *What really has to be clarified?* Only that goes to the human: one question at a time, multiple choice, the recommended option first; for a bot Front agent as "Needs you" on an item. What the specification or the code already answers is not asked.

| Outcome | Status of the ticket | What follows |
|---|---|---|
| ready to code as it is | `ready` | the Controller may take it |
| ready to code after the agent closed gaps from context | `ready` | the same; the sources and assumptions are in the ticket |
| needs clarification | `needs-info` (with GitHub issues the label `needs-info`) | nothing builds; the open questions are in the ticket and on the Front agent's list, and the status table shows the ticket under "Waiting for you" |

`ready` is the project's existing state, now with a stricter meaning ("ready to code"); `needs-info` is the existing label name of the issue mode, used in both modes; `draft` stays "not assessed yet". No parallel vocabulary.

**The result is written into the ticket**, not left in the conversation: the `Assessed: <outcome>, <date>` line (so it can be seen later why a ticket was called ready), the goal, acceptance criteria as a numbered list, the limits (`Out of scope`), the interfaces with states, the level, the assumptions marked `Assumption:` until the human confirms them, the open questions (each marked blocking or not), and the references used. New terms go to `GLOSSARY.md`, a decision that is hard to reverse to an ADR (`domain-modeling`), as the skill does; decisions that are neither stay in the ticket, where the next reader finds them.

**Proportion.** The short step is allowed only when the ticket is Level 1 **and** adds no new interface, data or state, and it is a small fix, a documentation ticket, or a finding from acceptance or a live test that already states what was seen and what was expected. For these the Front agent checks the form, reads what it needs from the sources, writes `Assessed: ready as written, <date>` and, in the ticket's Assessment section, that it took the short step and why it qualified; questions come up only if something does. Never leave the line out: it is what the Controller reads, and a single line without that reason is a stamp, not an assessment. Level 2 and 3, anything that adds an interface, data or a state, and every ticket brought over from an outside tracker get the full step.

**A backlog, and tickets that were `ready` before.** A backlog is sharpened in the order it will be built, not all at once: the next tickets the Controller would take (the critical path first), a few at a time. Later tickets stay `draft`; they change with what is built before them, and the answers to earlier ones often settle theirs. A ticket that is already `ready` but has no `Assessed:` line (it was marked ready before this step existed) is sharpened the same way, in build order, before it is next taken; `agentic-factory status` lists such tickets. One that is already being built is left alone.

**What the ticket holds.** Besides the `Assessed:` line, the Assessment section lists the **sources read** (one per line, file and section), what each closed, every `Assumption:`, and the terms and ADRs that came out of it, so that a later reader can see why the ticket was called ready. The Open questions section has one fixed form:

```
- (blocking) Which date format?
  Answer: ISO 8601, decided by the owner, 2026-11-25
- (not blocking) Which colour for the badge?
```

The marker `(blocking)` or `(not blocking)` comes first, in English, exactly. A blocking question is closed by an `Answer:` line with a real answer under it (indented, or on the next line; `TBD` or an unfilled `<...>` is none), by `[x]` in front of the marker, by striking the item through (`~~...~~`), or by moving it under a heading "Answered questions". Every section "Open questions" is read, with its sub-headings (which may group the questions); `- None` says that nothing is open. Nothing is passed over in silence: an item without a marker, a plain paragraph, a blocking question without an answer, a `(blocking)` anywhere else in the ticket (nested under another item, under another heading; text in backticks does not count) or in a code block of these sections, and a heading that only looks like the open questions are all not ready to code, and the message names the line (the first five, then a count).

**What code checks, and what it cannot.** The Controller takes a ticket only when its Status is `ready` (in issues mode: the ready label, and not `needs-info`) and the form holds (`controller/ticket.mjs`): an `Assessed:` line with a ready outcome and a real date, a goal, acceptance criteria as a list, the limits, the architecture level, and no open question that is unclear or unanswered. Sections are found by their heading, `#` to `######`, in English (`Goal` or `What to build`; `Observable acceptance`, `Acceptance criteria` or `Acceptance`; `Out of scope`, `Not in scope`, `Non-goals` or `Limits`; `Open questions`) or German (`Ziel`; `Abnahme` or `Abnahmekriterien`; `Nicht im Umfang`, `Abgrenzung` or `Grenzen`; `Offene Fragen`), and the message says which headings were looked for. It sees form, not quality: it cannot tell a good acceptance criterion from a vague one, and the assessment is a judgement that can be wrong. Whoever can edit the ticket text can write an `Assessed:` line; the check cannot tell who did. The Architect's spec review, the Tester and the review protocol still check against the specification.

**Where it runs.** With a ticket file: `steering/tasks.mjs` (`list ready`, `set <T> building`, `check <T>`) and the first `mkspec.mjs dev` or `specreview` for the ticket. With GitHub issues: `steering/issues.mjs` (`ready`, and `claim`, which is the gate; `mkspec.mjs` does not read an issue). In issues mode the labels are the status, the one source of truth: `needs-info` means "waits for the human's answer", which is the triage meaning ("waiting for more information") with the Front agent's blocking question as the thing waited for, and it wins over the ready label: an issue that carries it is left out of the ready list and `claim` refuses it, whatever `steering.readyCheck` says (unless it is already labelled in progress). What does not pass the gate, on purpose: work that is already in progress (Status `building` or later, an issue labelled `in-progress`, a spec that exists, and a `dev` spec whose `--review` is this task's own architecture spec review, on origin with `Verdict: pass`, so that a ticket edited after its spec review is not stopped halfway: the message is still printed), and the roles that only follow a started ticket (`rework`, `test`, `reeval`, `conf`). Not gated, so named: a worker started by hand without `mkspec.mjs`, and `mkspec.mjs dev` for a task whose reference is not a readable ticket file (with `enforce` that is refused: a fast-lane or debt task needs its ticket file too; `baseline`, `steward`, `audit` and `retro` have no ticket).

**Existing projects.** `steering.readyCheck` is `warn` unless the project sets `enforce` (new projects start with `enforce`); `update` never changes it. With `warn` a ticket that is not ready to code is still taken, with one exception that changes what an existing project does. After `update`, in GitHub-issues mode, an issue that carries `needs-info`, also next to the ready label, is no longer listed or claimed, also with `warn`; remove the label once it is answered (a claim of an issue already labelled in progress is not stopped). Listing says nothing; each start step prints the message (`set <T> building`, the first `specreview` and the first `dev` spec, `claim`), and the human sees the list where they look anyway: `agentic-factory status` (a hint, and the lines "Waiting for the human" and "Marked ready, not ready to code"), `agentic-factory doctor`, and the Controller's `status.md` if its handbook is current (an edited `CONTROLLER.md` is kept by `update`; the new text is in `.factory/new/`, and until it is merged the Controller learns of the rule only from the script messages). A ticket already in progress is never stopped, whatever the setting. To switch enforcement on: let the Front agent sharpen the listed tickets in build order, then set `"steering": { "readyCheck": "enforce" }` in `factory.config.json`, run `agentic-factory update` and `agentic-factory start`. With GitHub issues, `enforce` also requires the ready label: `claim` refuses an issue without it. Under `enforce`, every ready listing ends with one short line naming what it left out, and the Controller keeps a "Needs front agent" line in `status.md` for as long as that is so. A fast-lane or debt task needs its ticket too.

**Not yet proven.** The step has not been run with a real Front agent; the check has been run only against test fixtures and stand-ins for `gh` and Orca, never in a live Controller. Treat the first sharpened tickets as the trial, and tell the Front agent where it reads wrongly.

## The life of a task

```mermaid
flowchart TD
  A[Wish or finding] --> T[Ticket and spec]
  T --> AR{Architect checks the spec}
  AR -- level 3 --> SD[Human decides<br/>ADR with options]
  SD --> AR
  AR -- pass --> D[Developer builds, test-first]
  D --> TE{Tester checks independently}
  TE -- findings --> D
  TE -- pass --> K{Architecture conformance<br/>for level 2/3}
  K -- pass --> WV[Wave: merge,<br/>full suites, push to main]
  WV --> PV[Preview updates itself]
  PV --> AB[Human accepts]
```

1. **Ticket and spec:** goal, limits, acceptance criteria and the **architecture level**. Large efforts are cut into small, individually demonstrable slices first.
2. **Architecture before the build:** level 1 is inside one module; level 2 is a new interface, decided by the Controller; level 3 is new contracts, responsibilities, data flows or technology, decided by the human through an ADR with options and a recommendation. An Architect confirms the level. Building starts after its `pass`.
3. **Build:** a Developer builds test-first, keeps a checklist of every requirement, pushes after each item and self-reviews against the spec at the end.
4. **Independent test:** another worker checks against the spec and runs the full suites. Findings go back to the Developer; then a fresh Tester checks again.
5. **Conformance:** for levels 2 and 3 an Architect checks that the code implements the decided architecture, coarsely.
6. **Wave:** the Controller collects passed tasks and merges them, each at the commit its review covered (recorded in the Controller's journal), never at a branch tip that moved after the review. The full suites run once on the merged state, then it goes to `main`. A wave starts when two tasks are waiting, one has waited 60 minutes, or a task blocks others.
7. **Acceptance:** the human's preview pulls the new `main` automatically. The human tests there in their own environment, on a private copy where data is involved. Findings become new tickets.

**Bugs** take the same path. First a test must show the bug; no reproduction, no fix.

## Branches and worktrees: the mechanics of one ticket

Every ticket, whether a GitHub issue or a task file, becomes exactly one branch and one worktree per worker. Nothing is built in the main checkout.

| Step | Who | Where | What happens |
|---|---|---|---|
| 1. Ticket is `ready` | Front agent | issue `#12` or `docs/tasks/T12-<slug>.md` | goal, outside-in evidence, level, acceptance, limits, an `Assessed:` line from the [sharpening step](#sharpen-the-ticket); checked for conflicts with the project's rules; a line in `inbox.md` |
| 2. Spec review | Architect (read-only) | branch `agents/t12-specreview` from `main` | commits only `docs/reviews/T12-architecture-spec.md`; `Verdict: pass` |
| 3. Build | Developer | **new worktree** `<workspaces>/<project>/t12/` on **new branch** `agents/t12` from `origin/main` | checklist of every acceptance item in the report; one item at a time: failing test, implementation, commit, **push after each item**; targeted checks only; self-review against the spec; merge `origin/main` at the end; report `docs/reports/T12-….md`; `worker_done` with branch and SHA |
| 4. Review round 1 | Tester (fresh context, read-only) | temporary branch from the reviewed SHA with `origin/main` merged in; findings on `agents/t12-review-1` | runs the full gates itself through the project's gate (`<controllerDir>/gate`); checks the flows; commits only `docs/reviews/T12-review-1.md` with `Reviewed commit: <SHA>` and `Verdict` |
| 5a. `fail` | Developer | **the same worktree and branch** `agents/t12` | fixes each finding test-first, commits, pushes; "Rework 1" in the report; a new Tester writes `T12-review-2.md` on `agents/t12-review-2` |
| 5b. `pass` | Architect (level 2/3 only) | `agents/t12-conformance` from the passed SHA | coarse boundary check, `T12-architecture-conformance.md` |
| 6. Wave | Controller | worktree `<workspaces>/<project>/coordinator-integration/`, branch `integration` reset to `origin/main` | merges each passed task branch **together with the review branch of its passing round** (`agents/t12` and `agents/t12-review-2`, plus the conformance branch for level 2/3), one branch at a time (an octopus merge is rejected by the push gate), carrying the merged commits' ADR references into the merge message, runs the full gates once itself (no earlier gate run of a Developer or Tester stands in for it; only the [docs-only path](testing.md#documentation-only-changes) differs), **pushes `integration` to `main`** only when they pass; the pre-push hook verifies that every commit is an ancestor of a `Verdict: pass` review SHA found in the pushed tree |
| 7. Preview and acceptance | human | the preview clone on the human's machine | follows `main` automatically; findings become new tickets |
| 8. Cleanup | Controller, every cycle | all worker hosts | closes the worker's terminal, releases the dispatch, removes worktree `t12/` once its branch is merged or safely on origin, deletes merged `agents/t12*` branches. The ticket status is the wave's job: its last branch sets `Status: integrated`, or the Controller closes the issue after the push |

```mermaid
gitGraph
  commit id: "main"
  branch agents/t12
  commit id: "item 1 (test+impl)"
  commit id: "item 2"
  commit id: "report, merge main"
  branch agents/t12-review-1
  commit id: "T12-review-1.md: fail"
  checkout agents/t12
  commit id: "rework 1"
  branch agents/t12-review-2
  commit id: "T12-review-2.md: pass"
  checkout main
  branch integration
  merge agents/t12 id: "wave: merge task"
  merge agents/t12-review-2 id: "wave: merge review, full gates"
  checkout main
  merge integration id: "push integration:main"
```

Rules that make this safe:

- **One worker, one worktree, one branch.** Several tickets run in parallel because their worktrees do not touch. The Controller never changes git state inside a running worker's worktree. On the Controller's host a worker's worktree is a child of the Controller's workspace in Orca; on another host it stands alone.
- **Push after every item.** A server restart loses nothing; the Controller restarts the worker in its worktree with a resume order.
- **Review branches are never overwritten.** Round numbers are part of the name, so the history of a ticket is complete.
- **Workers never push to `main`.** Only the wave does, and only with the review coverage the hook checks.
- **Branch names carry the ticket**: `agents/t12`, `agents/t12-review-<n>`, `agents/t12-conformance`, `agents/t12-specreview`. The prefix comes from `project.branchPrefix`. In GitHub-issue mode the number is the issue number.
- **Worktree names carry the ticket too**, so `ls <workspaces>/<project>` is the list of work in flight. More entries than tasks plus a few means cleanup is overdue.

## When what is checked

| Stage | Who | What |
|---|---|---|
| While building | Developer | targeted: types, lint, the affected tests, the browser tests for the change |
| Per task | Tester | **full**: verify and browser suites on current `main` plus the branch |
| Per wave | Controller | **full** on the merged state, always run by the wave itself (no result of a Developer or Tester counts), push to `main` only on success (process rule: code goes to `main` only through the wave; the pre-push hook checks reviews, not gates) |
| At release only | release gate | additionally the Docker checks, the **security and load tests**, and a browser acceptance through the human's addresses |

**Functional-only reviews:** a review fails only for real functional defects: a specified flow does not work or gives wrong results, data is lost, or a change would reach a real external system. Missing tests, coverage gaps, edge cases, security, load and style become debt with a follow-up and block nothing. After at most {{MAX_ROUNDS}} review rounds (the project's `reviews.maxRounds`) a working feature is integrated. **Nothing is dropped:** the debt is collected by category and worked off in a **hardening phase** once the functional breadth is there. The human starts it; the Front agent proposes it. **Always on:** code quality (`ponytail-review`, coding standards) and architecture conformance are checked in every review; an architecture violation blocks, quality findings are fixed when trivial or become debt. **Not in daily runs, mandatory before release:** load, security and the other deferred checks slow development down (observed), so they run in the hardening phase and before every release, as a condition of release approval; no release while such a debt item is open, unless the human accepts it in writing. Daily exception: anything that could reach a real external system stays a blocker at once. Details: [reviews.md](reviews.md), [testing.md](testing.md).

**Push lock:** Git rejects every push to `main` not covered by a passing independent review. Architecture changes additionally need their approval. {{HOOK_ENFORCEMENT}}

**A waiver, a decided non-blocker:** a failed review stops the wave. If the Front agent decides in so many words that what failed it is a follow-up, not a blocker, and one exists, the Controller records that decision with `waiver.mjs` and quotes it; it never decides one. The Front agent may waive only findings classed `process` or `style`; a `functional` finding, a level-3 ticket, the last Tester round and anything after the round limit are the owner's decision. The waiver covers one review of one commit, names every blocker and major finding, never covers a finding classed security, data corruption, loss of input or gate, nor a red gate, and the wave still runs the full gate and merges exactly that commit; the review stays a fail. The class is the reviewer's own claim and the decider's identity the caller's: the code checks ids, levels and binding, not whether a class is right or who spoke, so whoever decides reads the findings file. The class never changes what fails a review (the functional-only rule above stands: security observations are debt and fail nothing); it only decides whether a finding that already failed a review can be waived. It is a way to settle a decided follow-up, not a way around a review: [reviews.md](reviews.md#a-waiver-a-decided-non-blocker-with-a-follow-up).

**Realistic test data:** the demo data reproduces the *shapes* of the real data with invented content, because defects found only by the human usually came from test data that was too tidy.

## Where things run

| Place | What |
|---|---|
| **Worker hosts** | zero or more servers, or the human's own machine: workers, test runs, waves. A remote server is an option, not a must; several are fine |
| **Controller host** | one of the worker hosts, or the human's machine |
| **Human's machine** | Front agent; the **preview**: the current `main` with the human's real environment, read-only, on a private copy of their data where data is involved |
| **Git host** | the repository; all worker branches go there, never to `main` directly |

- **Capacity by measurement and calibration:** the Controller starts workers by measured pressure (CPU, memory and I/O stall time, available memory, gate queue, foreign load, quotas), not by a fixed count. There are two classes: Developers are light and may start up to a higher CPU limit while the foreign plus unknown cores seen in a one-second sample are small (load that no sample attributes does not count); Testers and every other writing worker are heavy. The caps per host are starting values: they rise step by step while the host stays quiet and fall on overload (foreign load as a reason never lowers a cap; overload that foreign work causes does); the audit verifies. Gate slots adapt. Under pressure the order is critical path, nearly finished tasks, waves, new development, debt. Details: [capacity.md](capacity.md).
- **Gates:** test runs go through the project's own gate (`<controllerDir>/gate`, on every worker host), fair in order, pooled by unit and browser tests.
- **Documentation-only changes** (when the project sets `docsOnly.enabled`): a fail-closed check decides (plain Markdown and images in an allowlist of paths; never process files, review findings, tickets or agent instructions; the one exception is the ticket's own spec review and report, as new files); such a task needs no Tester when its ticket declares itself a documentation ticket (`Level: 1`, `Documentation only: yes`, both when the work started and when the check runs); its wave still runs the full gate once, so the saving is the Tester round. **Formatter on staged files** (`commands.formatStaged`): `pre-commit` formats the fully staged files, so format errors never cost a gate run or a review round. Details: [testing.md](testing.md#documentation-only-changes).
- **Load log:** load, memory and pressure once a minute.

## Models

| Tier | For |
|---|---|
| default | development, all Testers, spec and architecture reviews |
| small | mechanical checklist work |
| large | ADRs and level-3 architecture |

**Escalation ladder:** two failures on the same task, and the next attempt runs one tier higher. **Quota fallback:** below 10 % of the default agent's weekly quota, new workers start with the fallback agent on the mapped tier; running workers finish; after the reset it switches back. **Calibration:** the tier per role is a starting value; measured pass rates and rounds from the journal move a role down when it passes easily and up when failures cluster.

Orders follow fixed **templates per role**: numbered steps, "done when", abort criteria, reply format. A spec is always generated from the template with parameters, never by editing another task's spec.

## Working with the human

The rhythm is a setting (`rhythm.mode`), not a rule:

- **Day plan, night build** (the default on the originating project): by day the human tests on the preview and talks to the Front agent, findings become tickets at once; by night the Controller works alone; in the morning a handover with the new state, open questions and acceptance items.
- **Continuous:** the Controller builds whenever signed-off work exists and asks as questions arise.
- **Custom:** quiet hours define when the Controller may start new work.
- **Status on request:** one table with task, who works on it (role, model), state, next step and whether the human is needed. Below it, what is new on `main` and open acceptance items.
- **Questions to the human:** always one at a time, with options and a recommendation.
- **A bot as Front agent:** with `hosts.frontAgent.kind: orca-bot`, an Orca bot is the Front agent. One automation per bot wakes it only when a Controller's `status.md` has news for it (a precheck), it asks open questions as "needs you" items and as plain text in its chat, and code work goes through workers. One bot can serve several projects. Details: `docs/orca.md`, "Front agent as an Orca bot".

## The Controller's cycle

One cycle per wake-up, with no timer of its own. The heartbeat is what wakes an idle Controller, on every agent CLI: within a minute for a worker message, a finished wave or a new inbox line (new: after what `node inbox.mjs --done` recorded as handled; `inbox.md` is never rewritten), at each tenth minute while workers run or tickets are ready, and otherwise at most every 30 minutes. A Controller that hangs (busy, with no change in `status.md` or the journal for 25 minutes) is reported to the Front agent (an automatic restart exists but is off unless `hosts.controller.hung.restart` is `true`); one that is above its context threshold (default 50 percent) starts itself fresh after a wave or when idle (`restart.mjs`). See [Orca](orca.md#heartbeat). A worker event printed by `wait.mjs` reaches a Controller that is mid-cycle; it does not reliably wake an idle one. The Controller does not poll workers itself. Orca may read a Controller at its prompt, with `wait.mjs` running in the background, as busy. So the Controller tells the heartbeat itself: `node cycle.mjs end` as the last act of a cycle writes a marker, `node cycle.mjs start` as the first act of the next removes it and prints the worker mail it has not handled (`end` records that mail as handled). While the marker is believed (no `status.md` after it, a terminal that printed nothing for `hosts.controller.wake.quietSeconds`, 20 by default, a readable screen without a question) the Controller counts as idle whatever Orca says: mail, a finished wave or a new inbox line wake it within a minute or two, tickets it left unstarted once per marker, tickets and running workers at the tenth-minute check. An unanswered wake is repeated after `hosts.controller.wake.repeatMinutes` (10), at most three times; a new reason is never held back, and a Controller that never reacts is reported to the Front agent. Without the marker (an older handbook: `doctor` says so) everything works as before. Not yet confirmed by a real run, only against fakes. See [Orca](orca.md#heartbeat).

1. **Read events:** worker completions, questions and escalations, new inbox entries from the human, current `main`.
2. **React:** Developer done → Tester. Tester failed → while rounds are left, rework in the same worktree and the next round (one tier higher after two failures, when more than two rounds are allowed); after the last round no rework but a final functional re-evaluation (`mkspec reeval`) of the commit that round reviewed: a working feature is integrated at that commit with open points as debt plus an acceptance item, otherwise a question to the human. A fix after a passing round (failed conformance, red wave, merge conflict) is no failed round: rework and re-check as usual, allowed beyond the limit only after a round that says `Verdict: pass`. Tester passed → conformance for level 2/3, else the next wave. Worker question → decide it if covered by the rules (level 1/2) and write the decision down, else ask the human.
3. **Detect stalls:** a stall watch reads every worker terminal. A worker sitting at its prompt, reporting the model at capacity, or stopping early with "incomplete" gets a nudge directly into its terminal. A message alone does not wake a waiting worker.
**Workers never ask the human.** Every spec ends with the same block (`questionBlock` in `controller/lib.mjs`, rendered by `mkspec.mjs` into every role; `templates/AGENTS.md` says it too): a question goes to the Controller with `orca orchestration ask`, the worker goes on with whatever does not depend on the answer, and the Controller answers it or passes it to the Front agent. With the terminal runner the worker also starts with its CLI's ask-the-user tool off where there is a switch; under the Orca runner the block and a waiting-for-human detection are the layers ([Orca](orca.md#workers-never-ask-the-human)).

4. **Fill free capacity:** by the measured-capacity verdict and the priority order.
5. **Clean up, every cycle:** release finished workers (Orca reports their dispatch settled, even if the agent still sits at its prompt; not while their worktree holds uncommitted or unpushed work), remove worktrees whose branch is merged or safely pushed (push a WIP branch first if anything is uncommitted), delete merged branches. Worktrees of active or paused tasks stay, and each kept worktree is printed with its reason.
6. **Write the status:** `status.md` with a timestamp. The human's table is made from it.

## Handling disturbances

- **Tests under load:** known flakes may be rerun once, alone; three green isolated runs are the evidence. In a review an unchanged test that fails only by timeout under load does not fail the task. Root causes are fixed in their own tasks, never by weaker tests.
- **Foreign disturbances:** another project on the same host may churn the network; such runs count as environment and are repeated. The other project is never touched.
- **Merge conflicts in a wave:** the task's Developer resolves them on its branch; a Tester checks the resolution before the wave continues.
- **Server restart:** all agents are gone. The Controller inspects every worktree and restarts the workers in place with a resume order. Because every worker pushes regularly, nothing is lost.
- **Defects found by the human:** immediately a ticket and a retro trigger. The missing data shape goes into the demo data.

## Conventions

- **Numbers:** tickets are `T<n>`, each number exists once; check before creating. ADR numbers likewise.
- **Branches:** one per task; review branches carry task and round and are never overwritten.
- **Reports and findings:** `docs/reports/T<n>-….md` from the Developer, `docs/reviews/T<n>-review-<round>.md` from the Tester, `docs/reviews/<T>-architecture-….md` from the Architect.
- **Screenshots:** stay untracked under `.build/screenshots/` and are listed in the report; no binaries in git.
- **Decisions:** written down the moment they are made, with "decided by" and date. Details: [decisions.md](decisions.md).

## The factory improves itself

A journal of every event, a nightly **Pipeline Auditor**, a **retro** per hard agent run, a **fast lane** for small improvements (one at a time) and a **debt register**. Details: [improvement.md](improvement.md).

## Fixed rules, never negotiated

- **The factory has no outward effects.** Agents and their tests change nothing outside the repository and the demo or test environment: no production systems, no real accounts, no real data, no sending, deploying or deleting. Whether and how the *product* acts on external systems is a product decision of the project, recorded in its own docs.
- **The human's real data is untouchable:** tests run on demo data or a private copy. Nothing is written or deleted in the original.
- **No real data in the repo:** no company values, names, addresses or secrets in code, tests, fixtures or reports. `.env` is never committed, secrets are never printed.
- **Workers never push to `main`;** only reviewed state through a wave.
- **No bypassing hooks:** `--no-verify` is forbidden, and so is every other way around them (`HUSKY=0`, changing `core.hooksPath`, `git -c core.hooksPath=…`).
- **No real model calls in tests.**

## Tools and skills

| Tool | For |
|---|---|
| **Orca** or plain terminals | start workers in their own worktrees; messages between Controller and workers |
| **Git hooks** | commit: secret scan, protected files only with an ADR; push to `main`: passing review required |
| **Spec template** (`mkspec.mjs dev|rework|test|reeval|specreview|conf|audit|retro`) | uniform orders per role, always generated with parameters |
| **`gate`, load log, stall watch, `capacity.mjs`** | fair test runs, measurement, stuck workers, measured capacity |
| **Preview updater** | keeps the human's local preview on the current `main` |
| **ADRs** | every architecture decision with reasoning and "decided by" |

| Skill | For | Who |
|---|---|---|
| `grilling`, `grill-with-docs`, `domain-modeling`, `wayfinder`, `to-spec`, `to-tickets`, `prototype` | clarify, name things, plan, slice, fake; `grill-with-docs` also sharpens each ticket before it is ready | Front agent with the human |
| `tdd`, `diagnosing-bugs`, `ponytail` | build test-first and lean, reproduce bugs | Developer |
| `ponytail-review`, `code-review` | review independently | Tester |
| `ponytail-audit` | architecture health | Architect |
| `ponytail-debt` | the debt ledger for the hardening phase | Controller, Auditor |
| `retro` | improve the agents' environment after hard runs | Retro worker |
| `handoff`, `writing-for-agents` | handovers, orders and rules | Front agent, Controller |

Skills are vendored with pinned sources under `.agents/skills/`. Foreign skills are read completely before adoption; see `skills/SKILLS.md`.

## Where the rules come from

**This document is always kept current:** every new decision about the way of working goes in here at once, understandable for third parties, and in detail into `docs/coordinator.md`. Every rule traces to a decision with date and reason.
