# pi-minion

A [Pi](https://pi.dev) extension that delegates tasks to a background minion
process — `claude`, `agy`, `pi`, or `fm`, whichever CLI owns the requested model —
so the primary session isn't blocked while the minion works.

## Architecture

```mermaid
flowchart LR
    pi["pi session<br/>pi-minion extension"]
    sched["Cron schedules<br/>(croner, in-session)"]
    claude["claude -p<br/>claude-* models"]
    agy["agy -p<br/>gemini-* / gpt-oss models<br/>(catalog from `agy models`)\]"]
    piminion["pi --mode json<br/>gpt-* / provider:id models"]
    fmcli["fm respond --schema<br/>fm / fm:system / fm:pcc<br/>(macOS 27.x, /usr/bin/fm)"]

    pi -->|arm / stop| sched
    sched -->|tick spawns a job or workflow| pi
    pi -->|delegate job by model| claude
    pi -->|delegate job by model| agy
    pi -->|delegate job by model| piminion
    pi -->|delegate job by model| fmcli
    claude -->|result when done| pi
    agy -->|result when done| pi
    piminion -->|result when done| pi
    fmcli -->|result when done| pi
```

Each delegation spawns a detached headless CLI chosen by which adapter owns
the requested model; results are pushed back into the session when it exits —
no polling. `schedule_pi_minion` automates the same call on a cron, and
workflows fan out one job per step.

Model catalogs are live everywhere: pi's adapter routes against the parent
session's model registry, and agy's adapter parses
`agy --output-format=json models` at session start — agy excludes claude ids
at parse, and a registered claude adapter claims them once `claude` is
installed. Adapters are registered only when their CLI is on `PATH`: an
uninstalled CLI's adapter doesn't exist, owns nothing, and routes nothing,
so `claude-*` strings belong to whichever registered adapter claims them
(e.g. pi via its catalog). Short aliases like `gemini-flash` are derived
from agy's catalog, not hardcoded — a new Gemini or GPT-OSS release needs no
code change. Aliases resolve to the latest version's id with the requested
(or nearest, higher-preferring) effort suffix; a failed catalog refresh
keeps the last snapshot. `help_pi_minion` lists exact catalog ids drawn from
the installed adapters only, never derived aliases: pi entries are
provider-qualified (`provider/id`), claude, agy, and fm entries are bare ids. The help payload's usage notes additionally aggregate registered adapters' capability lines (e.g. fm's image markers) and any user-configured `usageNotes`, in that order.
Glob patterns in the config expand into the matching ids, so the listed
names always match what a request accepts at runtime. If a user names a
model vaguely, surface similar ids from that list for them to approve.

## Tools & features

### Delegate a task

**`run_pi_minion(task, model, effort, context?, maxBudgetUsd?, timeoutMs?,
maxTurns?, minion?)`** — spawn a background job. The adapter that owns the requested
model runs it (`pi`, `claude`, `agy`, or `fm`, per the model registry), as a
child process, and the call returns a job ID immediately, so your session
keeps working while the minion runs. The result arrives later as a transcript
message plus a collapsible `pi-minion-display` entry.

- Deliberately no status/result-check tool: results are pushed to you. If you
  find pi-minion job IDs fed to a *different* extension's subagent tools
  (`get_subagent_result`, `Agent`, `steer_subagent`), see
  [TROUBLESHOOTING.md](./TROUBLESHOOTING.md).
- Jobs are stateless, so `context` is required on every call unless the named
  minion's file sets `inherit_context` to `true` or a positive whole number:
  then the recent session transcript is attached automatically and `context`
  is optional extra instructions (new instructions, file paths, findings from
  prior jobs). Otherwise restate the
  prior findings/decisions this task depends on verbatim, or pass exactly
  `"No prior context."` — mixing the escape hatch with other details is
  rejected.
- `timeoutMs` is that run's idle limit: the run is stopped (`SIGTERM`, then
  `SIGKILL` after 5s) only once it has produced no stdout output for this
  long, so a long but talkative run is never killed merely for taking a while.
  It overrides the config default; set it per task to the longest silence the
  task can legitimately produce. An expired run reports "stopped after going
  silent for over …" and points at the job's `stdout.json`.
- `maxTurns` caps assistant turns for the run (a whole number from 1 to
  100000). The tool param wins, then the config `maxTurns`; the shipped config
  sets 400, so omitting it does not mean uncapped — only a request and a
  config that both omit it leave the run unlimited. Ten turns before the cap
  the run gets one steering nudge to wrap up. A run that reaches the cap is
  cancelled and its result carries a `maxTurns=N reached` note. The cap is the
  runner's own turn count, so it still bounds a CLI whose own `--max-turns`
  re-arms after a steering message. The job's frontmatter records the
  `maxTurns` that actually applied (`maxTurns: none` when uncapped).
- A clean-exit result is capped by `maxResultContextBytes` (default 4KB)
  and followed by the instruction "If you need more detail, see the report
  linked above and any files it references." (omitted when no `result.md`
  exists, and when the cap is `0`). Over-cap results keep a head slice plus
  bracketed notices pointing at `result.md`; `0` posts a pointer-only notice
  with no body. Under the standing prompt a compliant minion returns a
  concise summary and writes the full details to files it references, so
  `result.md` may itself be that summary rather than a complete report. The
  collapsible display entry is UI-only — pi never sends it to the model —
  and keeps the full `maxResultPreviewBytes` preview.
- When the CLI verifiably finishes a run, the runner closes the child's
  stdin — the CLIs' orderly-shutdown signal — and arms the usual
  `SIGTERM`/`SIGKILL` escalation after a 5 s grace, so a child that ignores
  EOF cannot linger.

**`list_pi_minions()`** — list this session's jobs. Shows running and recently
finished jobs in the current workspace with each job's `id`, `title`, `model`,
`effort`, `status`, and `reportPath`. Use it to recover a job ID after context
compaction, or to find a finished job's `reportPath` before writing `context`
for a follow-up task.

**`steer_pi_minion(id, message, deliverAs?)`** — send a message to a
still-running job of this session. `deliverAs` defaults to `"steer"`, which
lands after the current turn's tool calls and before the next model call,
redirecting the run; `"followUp"` queues the message as context for after
the minion has no work left. The job cannot ask back, so make `message`
self-contained. Only running `pi` and `claude` jobs support steering — agy
and fm have no steering channel — and a job that has already settled (or
whose stdin channel has closed) rejects the message. The tool reports the
message as delivered only once the write to the child's channel is confirmed,
so a channel that dies mid-run rejects instead of claiming delivery. Start a
follow-up run instead of steering a finished job.

### Schedule jobs

**`schedule_pi_minion(task, model, effort, context?, maxBudgetUsd?, timeoutMs?,
maxTurns?, minion?, cron)`** — run the same request on a cron schedule (local time, 5 or 6 fields, via
[croner](https://github.com/hexagon/croner)).

- Each tick spawns an ordinary `run_pi_minion` job; its result posts to the
  transcript and context without starting a main-agent turn (you'll see it on
  your next prompt). A spawn failure does start one.
- A tick is skipped (logged `status=skipped`) while the previous run is still
  going.
- It takes the same fields as `run_pi_minion`, `timeoutMs` and `maxTurns`
  included (`maxTurns` is a whole number from 1 to 100000); every tick uses
  the idle timeout and turn cap captured when the schedule was created. The cap
  resolves the call's value, then the config default, and with neither the run
  is pinned to no cap — editing `maxTurns` in `pi-minion.json` afterwards never
  retargets an existing schedule. A run that reaches its cap is cancelled with
  a `maxTurns=N reached` note.
- A run can end its own schedule: it's told to finish its reply with
  `[[STOP_SCHEDULE]]` alone on the last line once the goal is fully complete.
  That result posts with a "Schedule stopped" note and does start a turn
  (logged `status=unscheduled`, `self_stop`).
- Schedules live in memory only and stop when their session quits.

**`list_pi_minion_schedules()` / `cancel_pi_minion_schedule(id)`** — list or
stop this session's schedules. Stopping a schedule doesn't kill a run already
in progress; cancel the job itself with `cancel_pi_minion` and its
`lastJobId` (or `cancel_pi_minion_workflow` with `lastWorkflowId` for a
workflow schedule).

### Run workflows

**`run_pi_minion_workflow(title, context, maxBudgetUsd?, timeoutMs?,
maxTurns?, steps)`** — run a small dependency graph of minion jobs: `steps: [{
id, task, model, effort, dependsOn?, maxBudgetUsd?, timeoutMs?, maxTurns?, minion? }]`,
at most 10, up to 4 running at once. A step
starts as soon as its `dependsOn` steps are done and receives their results.

- A step's task inlines a dependency's output where it says
  `{{steps.<id>.result}}` (the id must be in its `dependsOn`); any dependency
  without a placeholder is appended as `Result of step <id>:` at the end.
- Large results become a preview plus a pointer to the full file; one step's
  inlined results together stay within `maxResultPreviewBytes`, split across
  its dependencies. A `dependsOn` listing the same id twice is rejected.
- Before anything spawns, a confirm dialog lists the steps grouped into
  stages with their models, efforts, waits, and the total budget. It starts
  on "No"; declining runs nothing, and a session without a UI refuses.
- The budget cap sums only steps whose adapter enforces `maxBudgetUsd`; steps
  on pi, agy, or fm are marked "no cost ceiling" and counted separately.
  A step whose model comes from a minion default is optimistically counted as
  enforcing at dialog time — the real adapter, and thus the marking, is only
  known once the step starts.
- `maxTurns` resolves per step, then the workflow-level value, then the config
  default (400 in the shipped config) — unlimited only when none is set, so
  omitting it never silently means uncapped. Like `timeoutMs`, the more
  specific value wins; the ten-turns-left wrap-up warning and the
  `maxTurns=N reached` note work as on `run_pi_minion`. A workflow-level
  `maxTurns` outside 1..100000 is rejected even when every step overrides it.
- Steps post no end-of-job message; one summary at the end (per-step
  status, model, `token_usage`, `cost_usd`, `reportPath`) starts a turn with
  each step's TLDR inlined — open the `reportPath` of the one step whose TLDR
  isn't enough, never every report.
- A step that fails, or that reports its packet unworkable (a one-line reason,
  then `[[STEP_BLOCKED]]` alone on its last reply line), aborts the whole run:
  running steps are cancelled, pending ones skipped, and the summary carries a
  "Needs attention" line naming the step and its reason. A failed, skipped, or
  cancelled step would otherwise only skip its dependents while independent
  branches kept spending.
- A step with dependents is told to lead its reply with a 3-5 line TLDR (its
  first line becomes the summary's TLDR) and keep detail after it; terminal
  steps keep the standing concise prompt.

The confirm dialog also auto-approves: `workflowAutoApproveSeconds` in
`pi-minion.json` sets how long it waits before approving (10 seconds in the
shipped config; `0` disables the countdown). While counting, the dialog
starts on "Yes" and shows a live hint beside the Yes row that turns red in
the last five seconds; any keypress cancels the countdown and the pending
approval, so the workflow waits for a manual answer. The same countdown
guards the `schedule_pi_minion_workflow` confirmation.

Either the calling agent proposes a workflow in chat first, or you ask for one ("use
a workflow ..."). Workflows live in memory only and stop when their session
quits.

**`list_pi_minion_workflows()` / `cancel_pi_minion_workflow(id)`** — list this
session's workflows (status plus each step's `jobId` and `reportPath`), or
cancel one: pending steps are cancelled, running steps are stopped, and the
summary posts quietly.

**`schedule_pi_minion_workflow(title, context, maxBudgetUsd?, timeoutMs?,
maxTurns?, steps, cron)`** — run `run_pi_minion_workflow` on a cron schedule. It takes the same
fields as `run_pi_minion_workflow` (`maxTurns` here is the per-step default,
resolved step, then workflow-level, then the config default — a whole number
from 1 to 100000, unlimited when all are absent).

- The graph, every step, and the cron are checked once up front; the confirm
  dialog (which adds the cron, next run, and per-run budget) is the only
  approval — later ticks never ask again.
- Each tick starts a fresh workflow, skipped (logged `status=skipped`) while
  the previous one is still going. A step that fails or reports its packet
  unworkable aborts that run (logged `status=workflow_aborted`); the run's
  summary posts without starting a turn unless the run ended the schedule, an
  abort happened, or no step succeeded, in which case it starts one and says
  so.
- Each step's budget cap and idle timeout are fixed when the schedule is
  approved, not re-read from `pi-minion.json` on later runs. A `maxTurns` set on
  the step or the workflow is pinned too; when both omit it, the schedule is
  pinned to the config default at approval time (400 in the shipped config), so
  a later config edit cannot start capping an approved schedule differently.
- The workflow must have exactly one final step (one no other step depends
  on); only that step is told it can end the schedule with `[[STOP_SCHEDULE]]`
  — its summary posts with a "Schedule stopped" note and starts a turn
  (logged `status=unscheduled`, `self_stop`).
- `list_pi_minion_schedules` shows `kind` and `lastWorkflowId`, the picker
  marks scheduled-workflow rows `⏱⇉`, and `cancel_pi_minion_schedule` stops future ticks.
  A session without a UI refuses.

### Specialized minions

A specialized minion is one markdown file under
`~/.pi/agent/pi-minion/minions/` (per user, not per project). The filename stem
is the name (`code-review.md` → `minion: "code-review"`), so it must be
kebab-case; only `.md` files are read. The body is the minion's system prompt,
and the shared operational tail (untrusted-data rule, orchestrator output
budget, headless note) is still appended — it replaces the generic "independent
pi minion" identity line rather than adding to it.

The file format is unchanged from earlier releases; only the directory moved.
`~/.pi/agent/pi-minion/agents/` is **no longer read** — there is no fallback and
no automatic migration, so move any definitions into `minions/` yourself
(`mkdir -p ~/.pi/agent/pi-minion/minions && mv ~/.pi/agent/pi-minion/agents/*.md ~/.pi/agent/pi-minion/minions/`) before
the next run. A definition left in `agents/` is simply invisible: it is not
listed, not validated, and naming it fails as an unknown minion.

```markdown
---
description: Reviews changes for correctness and security
model: sonnet
effort: high
tools: [Bash, Read, Grep]
maxTurns: 100
maxBudgetUsd: 2
timeoutMs: 600000
---

You are a code review specialist. Report real bugs, not style nits.
```

| Frontmatter       | Required | Type / range                         | Meaning                                                                                                    |
|:------------------|:---------|:-------------------------------------|:-----------------------------------------------------------------------------------------------------------|
| `description`     | yes      | non-empty string                     | One line shown in `help_pi_minion`'s `minions` list                                                        |
| `model`           | no       | non-empty string                     | Default model: a family alias or concrete CLI id, passed verbatim to the CLI (each CLI resolves its own).  |
| `effort`          | no       | non-empty string                     | Default effort, same levels as the `effort` tool param.                                                    |
| `tools`           | no       | string array or comma-separated text | Narrows the claude adapter's `--allowedTools` (see below).                                                 |
| `maxTurns`        | no       | whole number 1..100000               | Default turn cap.                                                                                          |
| `maxBudgetUsd`    | no       | positive number                      | Default cost ceiling (for adapters that enforce one).                                                      |
| `timeoutMs`       | no       | positive number ≤ 2147483647         | Default idle timeout.                                                                                      |
| `inherit_context` | no       | `true`, `false`, or positive integer | Attach the session transcript to standalone runs; absent/`false` = none. See below.                        |

Pin both `model` and `effort` to make the minion directly runnable via
`/pi-minions`: the command's autocomplete lists it plain. Leaving either unset
makes it an *agent-lane* minion — the primary agent classifies the task per
run against the routing table and delegates it via `run_pi_minion`; the
command lists it as `<name> (agent-lane only)` and refuses to spawn it, with
a hint naming the gap.

Keys beyond this table are ignored. An invalid file — bad YAML, missing or
blank `description`, empty body, wrong type, an invalid `inherit_context`
value, or a non-kebab-case filename — is skipped with a `minion_invalid`
lifecycle-log line, so one broken file never hides the rest. The directory is
rescanned on every request (no cache): an edit applies to the next run you
start, and to an existing schedule's next tick — a schedule with `minion`
replays the raw pre-merge request, so frontmatter `model`/`effort`/limit edits
reach the next tick (values you passed explicitly stay pinned), while its
inherited context snapshot is frozen at creation (see `inherit_context`
below). For minion schedules, the config defaults for
`timeoutMs`/`maxTurns` are also re-read each tick (frontmatter beats config;
explicit values stay pinned). Deleting the minion file makes the next tick
fail to start with an instructive error.

`inherit_context` applies to standalone runs (`run_pi_minion`,
`schedule_pi_minion`, and `/pi-minions <name> <task…>`); workflow steps and
workflow schedules always use their required workflow-level `context` and do
not inherit.

- `true` attaches the full active session context with compaction applied:
  the compaction summary, user messages, assistant text and tool calls, and
  tool results; system messages are skipped.
- A positive whole number `N` attaches the compaction summary (always, when
  present) plus the last N user messages, each with the agent turn that
  follows.
- Absent or `false` means no inheritance, so `context` stays required. An
  invalid value (zero, negative, non-integer, or a string) rejects the whole
  file through the usual `minion_invalid` warn-and-skip path.
- An empty session serializes to exactly `"No prior context."`.
- Tool results are capped at a 2 KiB head, with a trailing `[... truncated]`
  marker. The whole inherited context is capped at 512 KiB: an over-cap value
  keeps a 384 KiB head and 128 KiB tail joined by a bracketed
  `[... <N> bytes omitted ...]` notice.
- Inherited context comes first. When the delegating agent also passes
  `context`, it is appended under `Additional context from the delegating
  agent:`; when the session yields `"No prior context."`, the agent context is
  used alone (and with neither, the result is `"No prior context."`).
- On `schedule_pi_minion`, the inherited transcript is serialized once at
  capture time and frozen; every tick replays that same captured context.

- Pass `minion` on `run_pi_minion`, `schedule_pi_minion`, or a workflow step.
  With a minion, `model`/`effort` may be omitted only when the file supplies
  them. `help_pi_minion` lists the available minions as
  `minions: [{name, description, model, effort, inheritContext}]`:
  `model`/`effort` are the file's frontmatter default or `null` when the file
  defines none (a `null` means the caller must pass that field), and
  `inheritContext` is `true`, the configured number, or `null` when the file
  defines no inheritance. `help_pi_minion`'s `routingTable`
  (responsibility → model family + effort) comes from your override
  file only — there is no bundled default routing table — so when it is
  configured, pick the value by matching the task against it; when it shows
  *not configured*, the caller picks the model and effort itself from the
  available models and asks the user when unsure.
  `list_pi_minions` and `list_pi_minion_schedules` report each row's
  captured minion under the `minion` field; unknown names fail with the
  available names attached.
- Precedence per field: explicit call param > frontmatter > `pi-minion.json`
  default. `model`/`effort` have no config default, so a minion that defines
  neither and a call that passes neither is rejected with an error naming the
  minion and pointing at `help_pi_minion`'s `routingTable`, which
  resolves the task to a model family and an effort level. That table is
  defined only by your override file (`~/.pi/agent/extensions/pi-minion.json`);
  with no bundled default, an unset table means the caller picks the model
  and effort itself from the available models and asks the user when unsure.
- `tools` can only narrow: the effective list is the minion's entries
  intersected with the config's `allowedTools` cap (minimatch globs) when the
  config sets one. An empty intersection is rejected — never silently widened,
  since for claude an empty `--allowedTools` means unrestricted. Without
  frontmatter `tools`, the config cap applies unchanged; with an empty or
  absent config `allowedTools` (no cap), the minion's list is used as written.
  Only the claude adapter consumes this list: on any other adapter `tools` is
  ignored (logged as `minion_tools_ignored`), and `tools: []` is only an error
  for claude.
- The merged model still passes the provider/model allowlists and the cost
  gate; a minion cannot launder a gated model past them.
- A job started with a minion is titled and recorded `<minion>: <title>`
  (instead of the model), sub-sessions are named `<minion>: <name>`, schedule
  picker rows prefix `<minion> minion ·`, and a workflow step names its minion
  (`minion <name>`) in the confirm dialog, and in the plan/picker rows when no
  model is set. Minion files are never modified by pi-minion.

### Run a named minion directly

`/pi-minions <name> <task…>` runs the named specialized minion as a background
job without going through the primary agent. The first token is the minion
name; the rest of the line is the task and is required. The minion's file must
enable `inherit_context` (`true` or a positive whole number): the command
passes no `context`, so a minion without it is rejected by validation (the
context-required error is shown as a notification).

With no arguments (or whitespace only), `/pi-minions` keeps opening the job
browser; the keyboard shortcut always opens the browser.

- The first token autocompletes minion names from the live minion directory,
  filtered by prefix. Minions whose file does not pin both `model` and
  `effort` are tagged `(agent-lane only)` — the primary agent classifies those
  per run via `run_pi_minion`; typing such a name manually shows a hint
  instead of spawning a job.
- A missing task shows the usage line and spawns nothing; the names in it are
  tagged the same way. An unknown name shows the valid names.
- If the minion enables `inherit_context`, its transcript is attached exactly
  as on `run_pi_minion` (inherited context only; the command passes no agent
  `context`).
- Validation or spawn errors are shown as error notifications. A spawned job
  reports its job id and posts its result to the transcript like any other
  job.

### In the UI

**`/pi-minions` command (default key `alt+j`, see `shortcut` in
`pi-minion.json`)** — with no arguments opens a picker over currently running
jobs (including runs started by a schedule), then a scrollable detail modal
with the job's full streamed output. With `<name> <task…>` it runs the named
minion directly instead (see
[Run a named minion directly](#run-a-named-minion-directly)). The keyboard
shortcut always opens the picker. Models display as `<provider>/<model id> (<effort>)`,
omitting the effort parenthetical when unknown; before a run resolves its
model, the provider falls back to the adapter command, and a minion schedule
that has not run yet drops its model segment entirely. This session's schedules
are listed after them as
`⏱ <title> · <provider>/<model id> (<effort>) · <cron> · next <time>` (prefixed
with `<minion> minion ·` when the schedule names a minion); picking one asks to
stop it. Running workflows are listed first as
`⇉ <title> · <done>/<total> steps · <running step ids>`; picking one asks to
cancel it.

**Live status widget** — while jobs are in flight, an `aboveEditor` tree view
lists them with a spinner, elapsed time, and the latest streamed line, under
a `π minions · N jobs · N workflows` root row. A running workflow shows as a
`⇉` row (stage, steps done, elapsed) with its steps nested under it: `○`
pending, `✓` done, `✗` failed, `–` skipped/cancelled, plus the running step's
live row. Self-heals across `/reload`, `/new`, fork, and `switchSession` — a
job that outlives one of those keeps rendering instead of going permanently
blank (see TROUBLESHOOTING.md if it ever doesn't).

### Records

**Lifecycle log** — `~/.pi/agent/pi-minion/pi-minion.log` gets one terse line per job
started/exited/errored/cancelled, schedule scheduled/skipped/unscheduled, and
workflow started/finished/cancelled/declined — never stdout/stderr or UI
events. Rolls over to `pi-minion.log.1` once it would exceed 15MB.

**Sub-sessions** — every finished job is written as a pi session named
`<model>: <title>` (task as the user message, result plus per-model usage as
assistant messages), threaded under the calling session in `/resume`. A
calling session with no file (in-memory) writes instead to
`~/.pi/agent/sessions/pi-minion/<YYYY-MM>/`, which `/resume` doesn't list. A
workflow gets its own `⇉ <title>` session under the calling session — its
plan when it starts, its summary when it finishes, at zero usage so `/usage`
counts each step once — with its steps' sessions, named `<model>: <step id>`,
threaded under it. Either way,
[pi-usage-extension](https://github.com/tmustier/pi-extensions/tree/main/usage-extension)'s
`/usage` shows its tokens/cost under provider `claude`/`agy`/`pi` with the
real model id. Sessions are never pruned: job pruning only removes
`~/.pi/agent/pi-minion/<job id>/`.

## Requirements

- [Pi](https://pi.dev) (developed and tested against pi 1.0.1)
- At least one agent CLI on your `PATH` and logged in — `claude`, `agy`, or
  `pi` — for the models you want to delegate to (jobs run as headless CLI
  sessions), or the `fm` adapter (see below).

### fm (Apple Foundation Models)

The model strings `fm` and `fm:system` run the on-device system model;
`fm:pcc` runs Private Cloud Compute. Both run through the macOS
`/usr/bin/fm` CLI. Requirements:

- macOS 27.x or later. The adapter registers only when `fm` is on `PATH`.
- `fm:pcc` works only when pi-minion runs inside a Terminal.app context; fm
  does not serve PCC to other parents. Use `fm` or `fm:system` elsewhere.

Limitations (fm is a one-shot text/vision model, not an agent CLI):

- **No agent tools.** No file, shell, or web access; the task must be
  self-contained.
- **No cost tracking.** `maxBudgetUsd` is unenforced and `cost_usd` reads `n/a`.
- **No effort levels.** The requested `effort` is ignored.

Images are passed through context markers: `[image:<path>]`, optionally with a
label, and `[image:<path>:ocr]` / `[image:<path>:barcode]` (or `[ocr:…]` /
`[barcode:…]` in the context) for OCR and barcode detection.

## Installation

### As a pi package (recommended)

```bash
pi install git:github.com/junkfactory/pi-minion
```

Pi clones the repo, installs its runtime dependencies (`croner`), and loads
`extensions/index.ts` directly — there is no build step; that entry re-exports
`src/pi-minion.ts`. Manage the install with
`pi list` / `pi remove`; pin a tag with
`pi install git:github.com/junkfactory/pi-minion@v0.1.0` if you prefer.

### From a local clone (development)

```bash
git clone https://github.com/junkfactory/pi-minion.git
cd pi-minion && npm install
pi install ./pi-minion
```

Local packages are not touched by pi, so the `npm install` step matters
(`croner` is a real runtime dependency). For a one-off session without a
persistent install, load the source directly:

```bash
pi -e ./extensions/index.ts
```

Restart pi (or run `/reload`) after any install method.

## Using pi-minion

You can then prompt pi like

- Run a pi minion to explore this code base and summarize it
- Run a sonnet pi minion to debug this ticket
- Run an opus pi minion to review current changes at medium effort; budget $5; timeout 10 minutes
- Use a workflow: two sonnet minions review the current changes for bugs and performance, then an opencode-go/gpt-6-luna minion verifies their findings

## Configuration

[`pi-minion.json`](./pi-minion.json), at the package root:

| Field                        | Required                                                                                                   | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
|------------------------------|------------------------------------------------------------------------------------------------------------|-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `models`                     | no (`{ "allowed": [], "blocked": [] }`)                                                                    | Model-id filter: object with optional `allowed`/`blocked` string arrays; `help_pi_minion` hides a failing model and `validateRequest` rejects it. `blocked` wins over `allowed`; empty/absent `allowed` = no allowlist — every routable model passes. Entries are minimatch globs matched case-insensitively — exact ids, braces, `[char]` classes, `?`, `**`, and extglobs (`{a,b}`); `*` does not cross `/`; `!` negation is off (`!x` is treated as a literal) — so a pi pattern matches either the qualified `provider/id` ref or its bare id (`"gemini*"` matches every `gemini-<version>-flash-<effort>` id agy serves; `"opencode-go/*"` matches the qualified ref `opencode-go/gpt-6-luna`). Replaced wholesale by user override.                                                                                                                                                                                                                                                                                                                                                                                           |
| `providers`                  | no (`{}`)                                                                                                  | Provider-level filter over the same surface as `models.allowed`/`models.blocked`, evaluated per emitting adapter (each adapter checks against its own provider identity). `help_pi_minion` and `validateRequest` share the same gates, in order: providers first, then `models.blocked`, then `models.allowed` membership (a model must be both allowed and a string the adapter itself accepts). Object with optional `allowed`/`blocked` string arrays of provider names — `claude` (the claude adapter), `antigravity` (agy), `fm` (the fm adapter), or pi's catalog provider names (`opencode-go`, `openai-codex`, `amazon-bedrock`, …). `blocked` wins over `allowed`; entries use the same minimatch globs (case-insensitive), so a pi model is judged under its single provider and a provider block drops only that provider's refs; a model whose providers can't be identified is kept; a model string is hidden if **any** of its backing providers is blocked (or outside a non-empty allowlist) — pi resolves aliases itself, so a shared alias never exposes a blocked provider. Replaced wholesale by user override. |
| `allowedTools`               | no (absent = no cap)                                                                                       | Global claude-only tool cap, passed to the minion as `--allowedTools`; the other adapters never read it. Empty or absent omits the flag, so claude runs unrestricted unless a minion file's `tools` narrows it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `maxBudgetUsd`               | yes                                                                                                        | Default `--max-budget-usd`; the minion's cost ceiling. This config value is the default when a call omits `maxBudgetUsd`; the tool param overrides it per run or step.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `timeoutMs`                  | yes                                                                                                        | Stop the minion (`SIGTERM`, then `SIGKILL` after 5s) once it has produced no stdout output for this long — an idle backstop, not a wall-clock budget, so a productive run is never cut short. This config value is the default when a call omits `timeoutMs`; the tool param overrides it per run or step.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `maxTurns`                   | no (unlimited; shipped config: 400)                                                                        | Default cap on assistant turns per run, a whole number from 1 to 100000. The `run_pi_minion` param or a workflow step's `maxTurns` overrides it; a workflow-level `maxTurns` is the per-step default. The shipped config sets 400, so omitting `maxTurns` does not mean uncapped — only when neither the call nor the config sets one is the run unlimited. Ten turns before the cap the run is nudged once to wrap up; a run that reaches the cap is cancelled and its result carries a `maxTurns=N reached` note.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `workflowAutoApproveSeconds` | no (shipped `10`)                                                                                          | `workflowAutoApproveSeconds` — seconds the workflow confirm dialog waits before auto-approving; whole number 0..3600, `0` disables; while counting, the dialog starts selected on Yes with a live hint beside the Yes row that turns red at ≤5s; any keypress cancels the countdown and the pending approval; applies to `run_pi_minion_workflow` and `schedule_pi_minion_workflow` confirmations.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `pruneAfterDays`             | no (7)                                                                                                     | Job directories under `~/.pi/agent/pi-minion/` older than this are deleted at startup.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `maxOutputBytes`             | no (15MB)                                                                                                  | Disk/runaway backstop — kills the minion if its combined stdout+stderr exceeds this. Not a cost control; `maxBudgetUsd` covers that.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `maxResultPreviewBytes`      | no (50KB)                                                                                                  | Caps how much of a clean-exit result the `pi-minion-display` entry shows, and how much of a dependency's result a workflow step inlines. Display entries are never sent to the model; the model-facing post is capped by `maxResultContextBytes`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `maxResultContextBytes`      | no (4KB)                                                                                                   | Caps the result body of the model-facing completion message: over-cap results keep a head slice with bracketed notices pointing at `result.md` (plus a read hint), and `0` posts a pointer-only notice with no body. Applies to one-off and scheduled job results.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `shortcut`                   | no (`alt+j`)                                                                                               | Key bound to the `/pi-minions` picker.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `showGlyphs`                 | no (`true`)                                                                                                | Decorative glyphs (⇉ marks workflows, ⏱ schedules) in the widget and picker. pi-tui counts them as 1 cell, but a font fallback for a codepoint the terminal's font lacks can render wider/misplaced — set `false` to drop them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `adapterArgs`                | no (pi defaults to `-e builtin:mcp -e builtin:codemode`; claude/agy/fm to `{ "args": [], "preExec": [] }`) | Map from adapter name (`claude`/`agy`/`pi`/`fm`) to `{ "args": [...], "preExec": [...] }`; a bare `["--flag"]` array is still accepted and means `args`-only. `args` = extra CLI argv appended after that adapter's built-in flags (before the task positional / `--`). `preExec` = wrapper argv: the job spawns `spawn(preExec[0], [...preExec.slice(1), adapter.command, ...args])`, no shell, e.g. `["env","-u","AWS_PROFILE"]`; empty = spawn the adapter directly. The pi default explicitly loads the built-in MCP and codemode extensions, since `--no-extensions` (needed to stop recursive minions) otherwise disables them and MCP tools would be unreachable under the default `codemode` exposure. Replaced wholesale by the user override; a typo'd adapter key is ignored. Entries repeating a built-in flag are at your own risk — last-wins behavior is the CLI's.                                                                                                                                                                                                                                                  |
| `usageNotes`                 | no (`[]` in pi-minion.json)                                                                                | Optional user-authored help notes: an array of strings appended last into help_pi_minion's usage notes, after the shared notes and the notes contributed by registered adapters; entries are consumed as written (one line each by convention) and nothing about structure is exposed to agents beyond the lines themselves. Replaced wholesale by the user override (same as every top-level config key).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

An optional user override at `~/.pi/agent/extensions/pi-minion.json` is
shallow-merged over the built-in file above — present keys win (array
fields like `models` and `providers` are replaced wholesale, not concatenated),
absent keys fall through to the built-in value. A malformed or non-object
override is ignored (with a `console.error` warning) rather than failing
the extension. To match by substring across provider-qualified ids in
`models.allowed`/`models.blocked`, use `**/*` (e.g. `**/*-contributor*`),
not a single-`*` pattern.

## Development

Verification — unit suite, live smoke battery, interactive/UI checks — is
documented in [TESTING.md](TESTING.md).

There is no build step — Pi loads `extensions/index.ts` directly via its own TS
loader (`package.json`'s `pi.extensions` field points at that source entry,
which re-exports `src/pi-minion.ts`; there is no compiled artifact).

**Adding a fix or feature:**

1. Edit the `src/` module that owns the concern — `job-runner.ts` (job lifecycle), `workflow-store.ts` / `workflow-runner.ts`
   (workflow graph, dialog text, step scheduling),
   `output-capture.ts` (stdout/stderr capture), `job-store.ts` (in-memory job
   state), `tools.ts` (tool registration), `config.ts`, `format.ts`, `log.ts`,
   `child-session.ts`, `modal.ts` (detail-view event replay), `pi-minion.ts`
   (extension wiring only) — or `minion.ui.ts` (widget, picker, modal — no
   domain logic).
2. Extract new decision/formatting logic into a small exported pure
   function and unit test it directly, rather than testing through the
   spawned-process path — see `describeJobResult`, `resolveShortcut`,
   `deriveJobTitle` for the established pattern (a `fake*()` helper builds
   the input, no mocking of `child_process` needed).
3. Verify per [TESTING.md](TESTING.md): the unit suite for every change,
   the live smoke battery for behavioral changes (job lifecycle,
   routing/model filtering, workflows, status/error reporting), and the
   interactive checks for TUI changes.

**Releases** — cut from a clean working copy on `main`:

```bash
./.github/ci/tag.sh 0.2.5      # add DRY_RUN=1 to preview
```

The script runs the checks, appends a `## [X.Y.Z]` section to
[CHANGELOG.md](CHANGELOG.md) from the commit subjects since the last `v*` tag
(a hand-written section wins — write your prose first and generation skips),
commits `chore: release vX.Y.Z` with the version bump, moves `main` and the
`v*` tag onto that commit, and pushes both. The tag push triggers the `release`
CI job, which validates the tag against the tagged commit's `package.json` and
creates the GitHub Release with generated notes. Verify with `gh run list` and
`gh release list`.
