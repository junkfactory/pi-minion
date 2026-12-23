# Changelog

## [0.9.0]

`/pi-minions <name> <task…>` runs a named specialized minion directly as a background job, without the primary agent in the loop: the first token autocompletes the minion name (agent-lane minions tagged `(agent-lane only)`), the rest of the line is the required task, and the result posts to the transcript like any job; no arguments still opens the job browser. New minion-file frontmatter `inherit_context` attaches the session transcript to standalone runs — `true` for the full active context with compaction applied, a positive whole number for the compaction summary plus the last N user turns — serialized at request-capture time, frozen once on schedules, capped at 512 KiB total with 2 KiB per tool result, and combined under a label ahead of any agent-passed `context`; on `run_pi_minion` and `schedule_pi_minion`, `context` becomes optional when the named minion inherits. `help_pi_minion`'s minions list exposes the new `inheritContext` field. Minions whose file leaves `model`/`effort` unset stay routing-table targets for the primary agent: the slash command tags and refuses them with a user-facing hint instead of its old agent-facing error.

## [0.8.0]

- Record minion job usage in the host session via pi.appendUsage


## [0.7.2]

- Qualified `models.blocked` entries are authoritative again: the pi adapter's bare-id allowlist fallback (which lets a bare `models.allowed` entry gate a `provider/id` request) no longer overrides a block, so a config like `{ "models": { "blocked": ["github-copilot/claude*"] } }` hides those models from `help_pi_minion` and rejects them in `run_pi_minion` instead of re-admitting them bare. Block matching is now checked on both forms: a provider-qualified entry blocks only that provider's models (minimatch never crosses `/`), and a bare entry blocks every provider whose bare id it matches. A request naming a catalog entry exactly (bare id or `provider/id`) is judged against the exact entry alone, so a blocked model can no longer be run by dropping the provider prefix — a suffix-matching sibling cannot re-admit it. An alias-form request (`luna`, `provider/luna`) is judged through the concrete catalog ids it resolves to and blocked when every one of them is blocked; a shared alias or id with a non-blocked provider or version stays claimable, since pi resolves the concrete model at spawn — so a block on only one version of a shared alias can still be routed around by pi's latest-version preference.

## [0.7.1]

- Post delivery is now observable and self-healing. Every outcome logs to `pi-minion.log`: `post_failed` (the session handle rejected the post), `post_dropped` (no handle and the owning session had quit — the content is still in `result.md` and the workflow's child session), `post_flush_failed` (a post held during a session replacement that could not be delivered even after the replacement bound, or a pending-post cap overflow), and `post_retry` (a watchdog re-issue). Documented in TROUBLESHOOTING.
- Posts held during a session replacement (`/reload`, `/new`, fork, resume) that fail delivery on the bind flush are re-queued instead of dropped, and the pending queue is capped at 50 per session with a once-per-session overflow log; moving pending posts to a replacement applies the same cap.
- New single-retry watchdog: a post sent with a turn trigger that no turn ever picks up (possible while a background compaction such as pi-compact's is in flight and the run ends on an error path, or when the send fails asynchronously) is re-issued once when the session settles idle, tagged `watchdogRetry` in the message details so a later duplicate from pi's own queue drain is identifiable.
- `session_start` rehomes and binds posts before adapter detection, so a slow or failing detection can no longer leave a session unbound and drop its posts.
- New leaf `src/paths.ts` holds `JOB_ROOT`, breaking the `job-store` → `log` import cycle that the post logging would otherwise create.

## [0.7.0]

- Upgrade pi deps to 1.8.0 (no code changes needed: none of 1.8.0's breaking changes touch this extension's imports).
- New `workflowAutoApproveSeconds` config (bundled default `10`, whole number 0..3600, `0` disables): the workflow confirm dialog starts selected on Yes with a live `auto-approves in Ns` hint beside the Yes row — red at ≤5s — and approves by itself when the countdown elapses. Any keypress cancels the countdown and the pending approval and falls back to the safe No selection; a canceling printable key (including a leading `j`/`k`) types into the reason field instead of being dropped. Applies to both `run_pi_minion_workflow` and `schedule_pi_minion_workflow` confirmations. A dialog torn down by a session replacement (`/reload`, `/new`, fork, `switchSession`) can never auto-approve: the countdown clears via the component `dispose()` hook pi calls on overlay removal.

## [0.6.0]

- Report blockedKind question on cancel and stop confirms
- Upgrade pi deps to 1.7.0, croner and minimatch to 11

## [0.5.0]

- Bundled `routingTable` and `costGate` defaults removed from the shipped `pi-minion.json` — both are now defined only by your override file (`~/.pi/agent/extensions/pi-minion.json`); when `routingTable` is unset there is no table, so the primary agent picks the model and effort itself from the available models and asks the user when unsure, and when `costGate` is unset no cost gate is applied.
- `help_pi_minion`'s routing-table field is renamed `modelRouting` → `routingTable`, matching the override-file key; no compatibility alias (the rendered table still carries the `**Model Routing:**` title).

## [0.4.0]

- New ←/→ navigation in the open job-detail preview: when the picked job belongs to a workflow with more than one started step, the picker passes a step-nav context and the footer shows the step indicator on the single hint row (scroll keys + `← → step <id> · i/n` flush left, `Esc close` flush right). Left/right swaps the modal to the sibling step in place — retargeting the mounted state and replaying the sibling's `stdout.json` through one shared loader, so open and switch run the same sequence. Steps without a `jobId` are skipped, navigation clamps at the ends, and standalone jobs and schedules are unchanged.
- Loading-order fixes from a round of independent review: live stream events that arrive while a step's history is being replayed are held and applied after the replay (hold/flush on `JobUI`, with queued mutations re-checking the modal's current `jobId` so a queue stranded by a ←/→ swap drops itself); a finished step's turn badge now seeds from its frozen jobMeta (`turnsSeen`/`maxTurns`) when the live registry has already dropped the job; a sibling whose jobMeta was pruned shows a placeholder header instead of the originally opened job's title; and one malformed stored line no longer aborts the whole replay.

## [0.3.0]

- Let claude minions use skills and the full tool surface
- Document the release flow in README
- Fix prev-tag parse in tag.sh
- Port the pi-bridge.ext release flow with auto-changelog

## [0.2.4]

- While a workflow is running, the `alt+j`/`/pi-minions` picker now lists a nested row for every started step, not just the one currently running: completed steps get a ✓ prefix and failed steps a ✗ one, and selecting any of them opens the job's preview modal as before (prompt header plus a replay of `stdout.json`). A terminal job's preview now shows its finished marker instead of a spinner: the picker's open+replay fallback is factored into `openJobPreview(jobUI, id, meta)`, which calls `finishModalJob` for terminal job meta (mirroring the trail browser's detail view). Workflow widget rows, the workflow row itself, and the cancel-confirm path are unchanged.

## [0.2.3]

- `help_pi_minion`'s `minions` list now surfaces each minion's `model` and `effort` (the file's frontmatter value, or `null` when it defines none), so the caller can see before calling that a missing field must be passed explicitly, picked by matching the task against `help_pi_minion`'s `modelRouting` table (responsibility → model family + effort). Both runtime errors now name that table too: a minion that defines no model says to classify the task against it, and one that defines no effort says to take the effort from the effort after the `/` in the matching routing row.

## [0.2.2]

- Rename pi-minion's specialized-definition terminology from "agent" to "minion" throughout. Definition files now live in `~/.pi/agent/pi-minion/minions/`; the old `~/.pi/agent/pi-minion/agents/` directory is no longer read — there is no fallback and no automatic migration, so move definitions by hand. The file format (frontmatter keys, body-as-system-prompt) is unchanged.
- Interface renames (no compatibility aliases): `help_pi_minion` returns the list under `minions` instead of `agents`; `list_pi_minions` and `list_pi_minion_schedules` rows expose `minion` instead of `agent`; lifecycle-log events `agent_invalid`/`agent_tools_ignored` become `minion_invalid`/`minion_tools_ignored`; job titles, sub-session names, schedule picker prefixes, and workflow confirm labels say `minion`. Adapter identities and Pi host terminology are unchanged. Historical `pi-minion.log` lines keep the old `agent_invalid`/`agent_tools_ignored` tokens; only new lines use the renamed events.

## [0.2.1]

- Rename the public `agent` parameter to `minion` for `run_pi_minion`, `schedule_pi_minion`, and workflow steps. Existing agent files and internal agent handling are unchanged.

## [0.2.0]

- New specialized agents: markdown files in `~/.pi/agent/pi-minion/agents/` (filename stem = kebab-case name) whose body becomes the minion's system prompt — the shared operational tail is still appended — and whose frontmatter supplies optional `model`, `effort`, `tools`, `maxTurns`, `maxBudgetUsd`, and `timeoutMs` defaults. Pass `agent: "<name>"` to `run_pi_minion`, `schedule_pi_minion`, or a workflow step, with `model`/`effort` then optional; an explicit call param wins, then the file, then the config default. `help_pi_minion` lists `agents: [{name, description}]`. `tools` can only narrow `config.allowedTools` (an empty intersection is rejected, never widened) and it narrows the **claude adapter only** — every other adapter ignores the list (logged as `agent_tools_ignored`), so `tools: []` is an error for claude alone; an agent that defines no model/effort and a call that passes neither fails instructively, and invalid files are skipped with an `agent_invalid` lifecycle-log line. Agent jobs are titled `<agent>: <title>`, sub-sessions use `<agent>: <name>`, and schedule/workflow rows name the agent. Adds the `yaml` dependency for frontmatter parsing.
- New turn counter (current/max) across the UI: a job's turn progress shows as `N turns` (uncapped) or `N/M turns` (capped) on standalone job rows and workflow step rows (live and finished), as a `turn: N/M` badge in the detail-modal header, and as `· turn N/M` in the trail browser's steps-view labels and per-step detail modals. The count updates live on every turn start, is clamped to the cap when a capped run's stopping turn would show `maxTurns + 1`, and is simply absent for adapters that report no turn boundaries or for jobs whose first turn never starts. Finished jobs freeze the final counts into job meta, so the trail browser keeps showing them after the live registry drops the job.

## [0.1.0]

- New Troubleshooting entry: why a substring-looking `models.blocked`/`models.allowed` pattern like `*-contributor*` silently matches nothing against provider-qualified ids (minimatch `*` does not cross `/`), and why `**/*-contributor*` does. The README documents the `**/*` rule alongside its pattern rules.

- New `steer_pi_minion(id, message, deliverAs?)` tool: sends a mid-run message to a still-running job of this session. `deliverAs: "steer"` (default) lands after the current turn's tool calls and redirects the run; `"followUp"` queues the message for after the agent has no work left. Steering is supported by the pi and claude adapters only (agy and fm have no steering channel), and a settled job or a closed stdin channel rejects the message.
- New optional `maxTurns` cap on `run_pi_minion` and in the config: a whole number from 1 to 100000, unlimited when absent. The tool param overrides the config default; a run that reaches the cap is cancelled with a `maxTurns=N reached` note. Workflows accept `maxTurns` per step and at the workflow level (step overrides workflow, then the config default).
- `timeoutMs` is now an idle backstop rather than a wall-clock kill: every stdout line from the minion restarts the timer, so a long but productive run is never killed for taking too long and a stuck run's only kill is silence. A capped run is nudged once by steering ten turns before its cap (skipped when the cap is 10 turns or fewer, or the adapter has no steering channel), and each job's frontmatter now shows the resolved `maxTurns` (`maxTurns: none` when uncapped) so an unexpected cap can be traced.
- A job that verifiably finishes now has its child's stdin closed — the CLIs' orderly-shutdown signal — backed by the existing `SIGTERM`/`SIGKILL` escalation after a 5 s grace, so a child that ignores EOF cannot linger.
- The turn cap is now counted from each assistant turn's start rather than its completion (claude: the `message_start` stream event that opens the turn; agy: the response's first update), so a capped run stops before the turn after the cap runs at all; a turn that never finishes still counts. A `maxTurns` request on an adapter that reports no turn boundaries (none of the shipped four) is rejected instead of being silently unenforced.
- A stdin write that fails while a job is still running now surfaces as a warning on the job's result and closes the channel, so `steer_pi_minion` rejects later messages instead of reporting delivery; a turn cap whose stop frame cannot be written escalates to stopping the process. The failure is classified per write, so one whose error only surfaces after the run settled is still reported. `steer_pi_minion` now reports delivery only after the write callback confirms it.
- Scheduled jobs and workflows now pin `maxTurns` from the config default too (step, then workflow, then config), like `timeoutMs` and `maxBudgetUsd`, and pin an explicit no-cap when nothing sets one, so a later `pi-minion.json` edit can never retarget an existing schedule. A cap outside 1..100000 is rejected when the schedule or workflow is created — including an invalid workflow-level value that a step override would otherwise hide.
- README: corrected the run description (the adapter owning the requested model runs the job) and added `maxTurns` to both schedule signatures.
- Aligned dev dependencies with pi 1.5.0.
- A workflow step that fails, or reports its packet unworkable by ending its reply with a one-line reason then `[[STEP_BLOCKED]]`, now aborts the entire run: running steps are cancelled, pending steps are skipped. The single summary starts a turn carrying that reason in a `**Needs attention:**` line, so the packet can be revised and the workflow re-run; the interim mid-run failure alert (`formatWorkflowAlert`) is removed. The abort note trims a trailing period from the step's reason so it reads as one sentence.
