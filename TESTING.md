# Testing SOP

Verification for pi-minion changes, in two layers: the unit suite (fast,
mocks the spawned-process path) and a live battery run against a real Pi
session (exercises the real tools end to end). Behavioral changes need both;
UI changes additionally need the interactive checks at the bottom.

## Unit suite

```bash
npm run check   # tsc --noEmit
npm run test    # node --import jiti/register --test "test/**/*.test.ts"
```

There is no build step — Pi loads `extensions/index.ts` (which re-exports
`src/pi-minion.ts`) directly via its own TS loader, so the suite runs against
source.

## Live smoke battery

Standard end-to-end battery for behavioral changes: job lifecycle, model
routing/filtering, workflow scheduling, status and error reporting. Budget:
≈ $0.01, ≈ 3 minutes.

### Preconditions

- Source changes: `/reload` the session first (extension modules load at
  session start). Config changes need **no** reload — `help_pi_minion` and
  the run path call `loadConfig()` per invocation.
- Models: pick cheap ones from `help_pi_minion` (e.g. `deepseek-v4-flash`,
  `opencode-go/luna`), `effort: "low"`, `maxBudgetUsd` ≤ 1 per cell.
- Results post automatically; track jobs with `list_pi_minions` /
  `list_pi_minion_workflows` — never poll.

### 1. Baseline: models list

Call `help_pi_minion` and record the count. Aliases come first, then
concrete ids; adapters whose CLI is absent from `PATH` contribute nothing
(no claude aliases and no agy entries on a machine without those binaries).
Reference-machine baseline: **44 models**.

### 2. Five-cell matrix

| Cell                | Call                                                                                                                                                                                | Expected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
|---------------------|-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| standalone positive | `run_pi_minion` — `model: "deepseek-v4-flash"`, `effort: "low"`, `maxBudgetUsd: 0.5`, task: run `pwd` and `node --version`, reply exactly `DIR=<pwd> NODE=<version>`                | Posted result contains that single `DIR=… NODE=…` line, frontmatter with model, token usage, `cost_usd`, and a `result.md` link                                                                                                                                                                                                                                                                                                                                                                                  |
| standalone negative | `run_pi_minion` — `model: "bogus-model"`, trivial task                                                                                                                              | Immediate `Unknown model "bogus-model". Call help_pi_minion for the models usable here.` — no job id, nothing posted later                                                                                                                                                                                                                                                                                                                                                                                       |
| standalone cap      | `run_pi_minion` — cheap model, `effort: "low"`, `maxBudgetUsd: 0.5`, task: reply with EXACTLY 120 distinct numbered filler lines (guarantees >4KB but <50KB)                        | The model-facing post carries `[Showing lines 1-N of 120 (4.0KB limit). Use offset=N+1 to continue.]`, the closing `[Truncated: … Full result at …/result.md …]` notice, and the hint "If you need more detail, see the report linked above and any files it references."; the LAST filler line is absent from the post. Then read `result.md` from the named offset — all 120 lines are on disk (proves pointer escape hatch + display/model split + explicit-format tasks override the concise-summary prompt) |
| workflow positive   | Two-step workflow: `uname` runs `uname -s` (`deepseek-v4-flash`); `ack` (`opencode-go/luna`, `dependsOn: ["uname"]`) embeds `{{steps.uname.result}}` and replies `RECEIVED:<value>` | Summary "2 done"; reading the two `reportPath`s shows `Darwin` (or host value) then `RECEIVED:<that value>`; summary lists two different models                                                                                                                                                                                                                                                                                                                                                                  |
| workflow negative   | Workflow: step `bad` with `model: "bogus-model"`; step `after` with `dependsOn: ["bad"]`                                                                                            | Summary "1 failed, 1 skipped"; `bad` carries the `Unknown model…` reason on the indented line under its bullet; `after` is `skipped`. The failure settles the run in the same pump cycle, so this run posts only the summary — no mid-run alert (that path is unit-covered: `test/workflow-runner.test.ts` › "failure alerts").                                                                                                                                                                                  |

### 3. Provider filter (run when the `providers` config changed)

1. Create `~/.pi/agent/extensions/pi-minion.json` with
   `{"providers": {"blocked": ["opencode-go"]}}`.
2. Call `help_pi_minion`: models backed by that provider must be gone
   (shared aliases too — the every-backing-provider rule hides a string if
   *any* entry matches). On the reference machine the whole catalog is
   `opencode-go` (30/30 ids), so the list becomes `[]` — the empty result
   follows from registration (adapters whose CLI isn't on `PATH` don't get
   registered, so nothing is owned or emitted) combined with the provider
   filter; machines with mixed providers should lose only that
   provider's rows.
3. Run-time gate: `run_pi_minion` with a blocked model must fail with
   `Model <model> is excluded by the providers config (providers: …).
   Call help_pi_minion for the models usable here.`
4. Delete the override and call `help_pi_minion` again: the baseline list
   must return byte-for-byte (proves the diff came from config, not from
   broken enumeration).

## Interactive TUI smoke

Run against a real Pi session before considering interactive/TUI changes
(colors, keyboard handling, overlay sizing) verified — the unit tests mock
`ctx`/`tui` and can't observe real terminal rendering:

```bash
pi -e ./extensions/index.ts -p "some prompt that exercises the change"
```

## Countdown smoke (workflow steps, dev mode)

The standing smoke test for workflow mechanics and the step-preview modal in
a real dev-mode session: 3 parallel workflow steps, each counting down from
60 to 0, exactly one assistant turn per number (61 turns per step).

Launch it from the orchestrator session with `run_pi_minion_workflow`:

- 3 steps (`count-a/b/c`), no dependencies, model `opencode-go/deepseek-v4.1-flash`
  at `low` effort, workflow `maxTurns: 61`.
- Each step's task must state the turn mechanics explicitly: on every turn
  from 60 down to 1, output exactly that number AND make one trivial tool
  call (`bash` with `true`) — the tool call is what keeps the agent loop
  going to the next turn. The final turn outputs `0` with NO tool call,
  which ends the run.
- To stop early: `cancel_pi_minion_workflow` (running steps cancel cleanly).

Verify while it runs (open a step preview from the workflow picker):

- One number per turn, strict descending order, no merged lines.
- The modal's footer is one row: keys + `← → step count-a · 1/3` flush
  left, `Esc close` flush right; ←/→ swaps between the three steps in place.
- Live chunks keep arriving while a step runs (the hold/flush backfill
  ordering holds when swapping mid-stream).

Known failure mode (do not drop the tool-call instruction): a step whose
replies carry no tool call ends after its first turn — it either stops at
`60` or reports the one-number-per-turn constraint unsatisfiable
(2026-11-13). The `maxTurns: 61` cap is the backstop that turns a runaway
into a clean `maxTurns reached` cancel.

## Manual checklist for UI changes (widget, picker, modal)

- Widget appears on job start, ticks live, clears when the job finishes.
- Multiple concurrent jobs keep a stable order and get a "+N more" row once
  they exceed the widget's line cap.
- `/pi-minions` with no arguments (and the shortcut) list running jobs and open the modal.
- Modal scrolls with arrow keys (shift+↑/↓ to page), closes on Escape, and its border color
  matches the job's own resolved thinking level (not the main session's).
- A modal left open when its job finishes shows a `finished` marker and
  stays open/scrollable — it does not auto-close.

## Pass criteria

- Unit suite green on the same tree (502 tests at the last run).
- All five matrix cells match their expected outcomes; step contents read
  from `reportPath`, not just the summary statuses.
- Baseline list restored after the config undo.
- TUI/UI changes: the interactive smoke and checklist pass on a real
  terminal.

## Execution log

- 2026-11-13 — step-preview footer alignment + countdown smoke: 3×60→0
  steps ran green against dev mode; footer verified as one row (keys/step
  indicator left, Esc close right), ←/→ swap verified mid-stream; first
  attempt without the tool-call instruction failed as documented above
  (steps stopped at turn 1).

- 2026-10-07 — providers filter feature: matrix 4/4 green; provider block
  emptied the list as designed; undo restored 44/44; run-time gate proven
  by unit tests (mutation-checked `.every` regression test).
- 2026-10-07 — refresh-retry + agy stale-keeps (`f47e`): matrix 4/4 green
  on the reload; `Unknown model` path exercised through the new awaited
  catalog refresh.
- 2026-10-07 — `models.{allowed,blocked}` rename + exact-id help listing:
  matrix 4/4 green; new baseline 60 (30 catalog ids + 30 `provider/id`
  pairs, derived aliases dropped by design; claude/agy absent from PATH).
  Provider block hid 59/60 — bare `claude-haiku-5-5` survived because
  `providersOfModel` attributes it to the claude adapter (claim order,
  `providersOf() → ["claude"]`) even though pi serves it from opencode-go;
  pre-existing attribution quirk, not a regression. Undo restored 60/60.
- 2026-10-07 — config-bound adapter factories + detect-and-register
  registry: registration=presence; provider gate evaluated first;
  `allowed ∩ rawOwns` membership; suite green.
- 2026-10-07 20:37 PDT — live battery on the registry refactor caught a
  real regression: `session_start` raced the startup chain's
  `loadConfig()`, skipping `ensureRegistry` + `startSession` seeding —
  session answered `models: []` and every dispatch `Unknown model`
  (baseline, standalone-positive, workflow-positive failed; both
  negative cells passed). Fixed via self-loading `ensureRegistryReady()`
  - regression test; suite 490/490. Post-reload run fully green:
  baseline 60; matrix 4/4 (`DIR=… NODE=v24.20.0`, `RECEIVED:Darwin`,
  exact bogus rejection, `1 failed, 1 skipped`); §3 block → `models: []`
  (claude-haiku-5-5 now correctly hidden), gate message exact, undo
  byte-identical 60/60.
- 2026-10-09 — live battery on the model-facing context split
  (`maxResultContextBytes` 4KB cap + display/model content separation +
  S1 summary prompt + step verbatim instruction): unit suite 502/502,
  tsc clean. Matrix 4/4 green: standalone positive posted `DIR=… NODE=v24.20.0`
  with the reworded hint "If you need more detail, see the report linked
  above and any files it references."; standalone negative rejected
  `bogus-model` with the exact gate message, no job id; workflow positive
  2 done, reportPaths showed `Darwin` then `RECEIVED:Darwin` (step-result
  channel intact under STEP_RESULT_INSTRUCTION); workflow negative
  `1 failed, 1 skipped`. Baseline list 60/60. Pre-reload observation: a job
  posted before `/reload` still carried the old hint literal — expected,
  extension modules load at session start.
- 2026-10-09 — new fifth matrix cell (standalone cap) validated live:
  120-line (~10.8KB) filler result posted as `[Showing lines 1-43 of 120
  (4.0KB limit)...]` + truncated notice + reworded hint; last line absent
  from the post; reading `result.md` from offset=44 returned all remaining
  lines through `CAPCHECK 120` (escape hatch proven against real CLIs;
  explicit-format task correctly overrode the concise-summary prompt).
