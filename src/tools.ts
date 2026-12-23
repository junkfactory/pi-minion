import { randomUUID } from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionContext
} from "@earendil-works/pi-coding-agent";
import { Cron } from "croner";
import { Type, type Static } from "typebox";
import type { AgentCliAdapter, MinionConfig, MinionRequest } from "./adapters/types.js";
import {
  ensureRegistry,
  getAdapter,
  listAdapterNames,
  listAdapters
} from "./adapters/registry.js";
import {
  DEFAULT_MAX_RESULT_PREVIEW_BYTES,
  MAX_MAX_TURNS,
  MIN_MAX_TURNS,
  loadConfig,
  readPromptConfigSync
} from "./config.js";
import {
  MINION_DIR,
  defaultLog,
  resolveMinion,
  listMinions,
  type MinionLog,
  type MinionSummary
} from "./minions.js";
import {
  combineInheritedContext,
  entriesFromAgentMessages,
  serializeInheritedContext
} from "./session-context.js";
import { confirmWorkflow } from "./minion.ui.js";
import { startWorkflowSession } from "./child-session.js";
import { glyph } from "./glyphs.js";
import { formatModelEffort, formatStepsModelEffort } from "./model-display.js";
import { deriveJobTitle } from "./format.js";
import { assertContextNotMixed, startJob, validateRequest } from "./job-runner.js";
import {
  clearJobViews,
  getJobUI,
  jobMeta,
  jobs,
  markJobFinished,
  peekJobUI,
  relevantJobsForSession,
  resolveOwnedJob,
  steerJob,
  stopJob
} from "./job-store.js";
import { logJobEvent } from "./log.js";
import {
  formatNextRun,
  hasStopMarker,
  resolveOwnedSchedule,
  scheduleIdsOwnedBySession,
  scheduleModel,
  scheduleResolvedModel,
  schedules,
  STOP_SCHEDULE_INSTRUCTION,
  STOP_SCHEDULE_MARKER,
  stopSchedule
} from "./schedule-store.js";
import {
  cancelWorkflow,
  defaultWorkflowDeps,
  startWorkflow,
  tickWorkflowSchedule,
  type WorkflowDeps
} from "./workflow-runner.js";
import {
  formatWorkflowConfirm,
  formatWorkflowPlan,
  formatWorkflowScheduleLines,
  MAX_WORKFLOW_STEPS,
  newWorkflow,
  resolveOwnedWorkflow,
  minionDefaultBudgetSteps,
  unenforcedStepIds,
  withEffectiveLimits,
  isWorkflowRunning,
  validateScheduledWorkflowGraph,
  validateWorkflowGraph,
  validateWorkflowMaxTurns,
  workflowBudget,
  workflowIdsOwnedBySession,
  workflowStatus,
  workflows
} from "./workflow-store.js";

// Keep in sync with README.md's "Using pi-minion" section — these are the
// human-facing example prompts, echoed here (via help_pi_minion) so a calling
// agent asked "how do I use pi minion?" has something concrete to relay instead of
// improvising.
export const PI_MINION_EXAMPLES = [
  "Run a pi minion to explore this code base and summarize it",
  "Run a sonnet pi minion to debug this ticket",
  "Run an opus pi minion to review current changes at medium effort; budget $5; timeout 10 minutes",
  "Use a workflow: two sonnet minions review the current changes for bugs and performance, then an opencode-go/gpt-6-luna minion verifies their findings"
];

// Agent-facing (not human-facing): what the caller itself needs to know
// before invoking run_pi_minion, beyond that tool's own parameter
// descriptions.
export const PI_MINION_USAGE_NOTES = [
  "task must be fully self-contained — each run_pi_minion job is stateless and has no access to this conversation or any prior job's result. Fill `context` on every call — not just retries — with task-relevant evidence, not an entire report; an earlier job id alone is not enough, since a job cannot look it up — unless the named minion shows `inheritContext` in help_pi_minion's minions list, then the transcript is attached for you and `context` is optional extra instructions.",
  "effort is required — cheap model + low effort for simple work, stronger model + higher effort for complex/risky work, and the user's choice wins (see run_pi_minion's effort description); maxBudgetUsd is optional and defaults to the configured maxBudgetUsd; timeoutMs is optional and overrides the config default (help_pi_minion prints that default under `defaults`) — it bounds silence, not total run time: the run stops only after this much with no stdout output at all, so set it per task to the longest silent gap the task can legitimately produce; the config default is a runaway backstop, not a plan.",
  "model must be one of `models` above — already filtered to what's installed on this machine. pi entries are provider-qualified (`provider/id`, e.g. `opencode-go/gpt-6-luna`); claude, agy, and fm entries are bare ids.",
  'If the user names a model vaguely or ambiguously (a brand like "gemini", a partial or outdated id, an old alias), filter `models` above for similar entries, present them to the user, and run only the id they approve — don\'t guess.',
  "schedule_pi_minion takes the same fields plus a cron expression (deferred: like the other schedule/workflow lifecycle tools it is not listed in the prompt unless activated — see the tool_search note) and runs the task on that schedule until cancel_pi_minion_schedule or this session quits; a tick is skipped while the previous run is still going; a failed tick's result stays quiet unless the run self-stops the schedule (a process error is the exception — it starts a turn). Use it only when the user asks for a recurring or later run (run_pi_minion for a one-off); every scheduled run replays the same task and context, so `context` must be self-contained; for a \"watch X until Y\" task, state the completion condition in `task` — a run that finds it met ends the schedule.",
  "run_pi_minion_workflow runs a small DAG of steps (task, model, dependsOn). Propose it (steps, models, budget) for 2+ independent subtasks or a produce→verify / research→synthesize chain — never single-step (that's run_pi_minion) — and call only after the user agrees (\"use/create/run a workflow\" counts as agreement: call directly without a proposal; never call speculatively). Steps are stateless: write each task self-contained and start it with what the step does (the confirm dialog shows only its first line). Set each step's timeoutMs to the longest stretch with no stdout output that step can legitimately produce (it bounds inactivity, not total time). A step may embed an earlier step's output as {{steps.<id>.result}} (list that id in dependsOn). Steps post no end-of-job message; a step that fails, or that reports its packet unworkable (a one-line reason then [[STEP_BLOCKED]] alone on its last reply line), aborts the whole run — running steps cancelled, pending ones skipped — and one summary at the end starts a turn of its own with each step's TLDR inlined and a 'Needs attention' line naming the step and reason — open a reportPath only for the step whose TLDR isn't enough, never every report; track it with list_pi_minion_workflows and cancel_pi_minion_workflow — don't poll (both deferred — see the tool_search note).",
  "schedule_pi_minion_workflow takes run_pi_minion_workflow's fields plus a cron expression (deferred — see the tool_search note); use only for a multi-step workflow that recurs or runs later (run_pi_minion_workflow for one-offs, schedule_pi_minion for a single recurring task); later ticks reuse the steps and context captured now, so make them self-contained — for a \"watch X until Y\" task, put the completion condition in the final step's task. The user approves once when it is scheduled, then each tick starts a fresh run (skipped while the previous run is still going) whose summary posts quietly unless the run self-stops the schedule or no step succeeded (uncancelled; then it starts a turn). It needs exactly one final step (one no other step depends on); only that step may end the schedule by finishing its reply with the stop marker; stop it with cancel_pi_minion_schedule (a run in progress is cancelled separately with cancel_pi_minion_workflow and the schedule's lastWorkflowId).",
  "All other pi-minion tools are registered but deferred — hidden from the prompt by default. Call `tool_search` (e.g. `tool_search({ query: 'pi_minion' })`) to discover and activate them on demand. Surface `tool_search` itself with `{\"defaultTools\": [\"+tool_search\"]}` in pi's settings, the `-t +tool_search` CLI flag, or by naming it directly in `defaultTools`; a project-scoped `.pi/settings.json` overrides this per project.",
  "For long-result tasks, tell the minion to lead with a concise TLDR — the posted summary may be truncated. For follow-ups, read the relevant sections of the prior report (list_pi_minions gives its reportPath) instead of reconstructing findings from memory.",
  "cancel_pi_minion only cancels jobs from this session — another session's id returns not found; if the job id dropped out of context, call list_pi_minions to look it up.",
  "steer_pi_minion sends a message to a still-running job of this session: deliverAs \"steer\" (default) redirects it after the current turn's tool calls, deliverAs \"followUp\" queues the message for when it has no work left. Only running pi and claude jobs accept steering (agy and fm have no channel); a settled or closed job rejects the message — start a follow-up run instead.",
  "maxTurns caps assistant turns per run (1..100000) and is optional: the call's value wins, then the config default (400 in the shipped config), and only with neither is the run unlimited. A capped run ends cancelled with a maxTurns=N reached note; workflow steps can set their own maxTurns, resolved step, then workflow-level, then the config default.",
  "when a task matches a listed minion's responsibility, pass `minion`: the minion supplies a curated system prompt plus model/effort defaults, and explicit model/effort still win. If the minion's entry in `minions` shows `model: null` or `effort: null`, the file defines none — classify the task against help_pi_minion's `routingTable` and pass the matching value(s) explicitly. With no configured `routingTable`, pick the values yourself; ask the user when unsure. When the minion's entry shows `inheritContext` in help_pi_minion's minions list, the transcript is attached for you and `context` is optional extra instructions.",
  "The routing table (task responsibility → model family + effort and fallback) is printed as `routingTable` in help_pi_minion's output when one is configured; when it shows *not configured*, choose model + effort yourself and ask the user when unsure. Classify tasks against it instead of looking for it in your prompt."
];

export const RUN_PI_MINION_PARAMETERS = Type.Object({
  task: Type.String({
    description: "The task to delegate without narrowing its scope."
  }),
  model: Type.Optional(
    Type.String({
      description:
        "A model usable on this machine; call help_pi_minion to list them. pi: `provider/id`; claude, agy, fm: bare id. Required unless the named `minion` supplies one; explicit wins over the minion's default. A minions entry with `model: null` (help_pi_minion) means the minion defines no model — pick the model from the `routingTable` yourself; when `routingTable` shows *not configured*, pick from help_pi_minion's `models` list instead and ask the user when unsure."
    })
  ),
  effort: Type.Optional(
    Type.String({
      description:
        "Required unless the named `minion` supplies one: low for simple mechanical work, medium for ordinary coding, high for debugging/review/risky changes (auth, money, data deletion, concurrency). A minions entry with `effort: null` (help_pi_minion) means the minion defines no effort — pick the effort after the `/` in the matching `routingTable` row's First Choice (or Fallback) cell yourself; when `routingTable` shows *not configured*, pick the effort for the task's risk level yourself and ask the user when unsure."
    })
  ),
  minion: Type.Optional(
    Type.String({
      description:
        "Optional: name a specialized minion from help_pi_minion's `minions` list — it supplies a curated system prompt and model/effort defaults; explicit model/effort still win. Names come only from that list; an unknown name fails with the list of valid names attached."
    })
  ),
  context: Type.Optional(
    Type.String({
      description:
        'Optional when the named minion\'s entry shows `inheritContext` (help_pi_minion): the minion then auto-attaches the recent conversation transcript per that value — still pass `context` for anything the transcript lacks (new instructions, file paths, findings from prior jobs). Required otherwise: task-relevant evidence, passed verbatim with file paths ("No prior context." alone if fresh — never mixed with other details).'
    })
  ),
  maxBudgetUsd: Type.Optional(
    Type.Number({
      description: "Cost ceiling override (USD); defaults to the configured maxBudgetUsd."
    })
  ),
  timeoutMs: Type.Optional(
    Type.Number({
      description:
        "Idle limit in ms (run stops after this long with no stdout output from the minion); help_pi_minion prints the config default."
    })
  ),
  maxTurns: Type.Optional(
    Type.Integer({
      minimum: MIN_MAX_TURNS,
      maximum: MAX_MAX_TURNS,
      description:
        'Optional cap on assistant turns, 1..100000 (both bounds enforced): the run is cancelled as soon as turn N+1 begins, with a "maxTurns=N reached" note. Omitted means the config maxTurns applies (400 in the shipped config), so omitting never silently means unlimited; the run is unlimited only when neither is set. A non-minion schedule pins that config default — or no cap — when it is created, so a later config edit never retargets it. A `minion` schedule instead re-reads the minion file and the config defaults each tick, so only an explicit caller value stays pinned.'
    })
  )
});

export const SCHEDULE_PI_MINION_PARAMETERS = Type.Object({
  ...RUN_PI_MINION_PARAMETERS.properties,
  cron: Type.String({
    description:
      'Cron expression in local time — 5 fields (minute hour day-of-month month day-of-week) or 6 with leading seconds, e.g. "0 9 * * 1-5".'
  })
});

export const STEER_PI_MINION_PARAMETERS = Type.Object({
  id: Type.String({
    description: "The id of a still-running pi-minion job started by run_pi_minion."
  }),
  message: Type.String({
    description: "The steering instruction or extra context to deliver — self-contained, since the job cannot ask back."
  }),
  deliverAs: Type.Optional(
    Type.Union([Type.Literal("steer"), Type.Literal("followUp")], {
      description:
        'When to deliver: "steer" (default) lands after the current turn\'s tool calls, before the next model call; "followUp" waits until the minion has no work left.'
    })
  )
});

export const RUN_PI_MINION_WORKFLOW_PARAMETERS = Type.Object({
  title: Type.String({
    description: "Short name shown in the confirm dialog and the status widget."
  }),
  context: Type.String({
    description:
      'Shared by every step: same rules as run_pi_minion\'s `context`.'
  }),
  maxBudgetUsd: Type.Optional(
    Type.Number({ description: "Cost ceiling per step (USD); defaults to the configured maxBudgetUsd." })
  ),
  timeoutMs: Type.Optional(
    Type.Number({ description: "Default per-step idle limit in ms (a step stops after this long with no stdout output); a step's own timeoutMs overrides it." })
  ),
  maxTurns: Type.Optional(
    Type.Integer({
      minimum: MIN_MAX_TURNS,
      maximum: MAX_MAX_TURNS,
      description: "Default per-step turn cap, 1..100000 (both bounds enforced); a step resolves its own maxTurns, then this value, then the config maxTurns (400 in the shipped config) — unlimited only when all are absent, so omitting never silently means uncapped."
    })
  ),
  steps: Type.Array(
    Type.Object({
      id: Type.String({
        description: "Unique id, lowercase letters, digits and hyphens only."
      }),
      task: Type.String({
        description:
          "Self-contained task; {{steps.<id>.result}} placeholders must list that id in dependsOn."
      }),
      model: Type.Optional(
        Type.String({
          description:
            "A model usable on this machine; call help_pi_minion to list them. Required unless this step's `minion` supplies one; explicit wins over the minion's default. A minions entry with `model: null` (help_pi_minion) means the minion defines no model — pick the model from the `routingTable` yourself; when `routingTable` shows *not configured*, pick from help_pi_minion's `models` list instead and ask the user when unsure."
        })
      ),
      effort: Type.Optional(
        Type.String({
          description:
            "Required unless this step's `minion` supplies one: low for simple mechanical work, medium for ordinary coding, high for debugging/review/risky changes. A minions entry with `effort: null` (help_pi_minion) means the minion defines no effort — pick the effort after the `/` in the matching `routingTable` row's First Choice (or Fallback) cell yourself; when `routingTable` shows *not configured*, pick the effort for the task's risk level yourself and ask the user when unsure."
        })
      ),
      minion: Type.Optional(
        Type.String({
          description:
            "Optional: name a specialized minion from help_pi_minion's `minions` list — curated system prompt plus model/effort defaults; explicit model/effort still win. Names come only from that list; an unknown name fails with the list of valid names attached."
        })
      ),
      dependsOn: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Steps that must finish successfully first; each result goes at its {{steps.<id>.result}} placeholder; a dependency the task has no placeholder for is appended at the end."
        })
      ),
      maxBudgetUsd: Type.Optional(
        Type.Number({ description: "Override the cost ceiling for this step." })
      ),
      timeoutMs: Type.Optional(
        Type.Number({
          description:
            "Idle limit for this step in ms (stops after this long with no stdout output); overrides the workflow default."
        })
      ),
      maxTurns: Type.Optional(
        Type.Integer({
          minimum: MIN_MAX_TURNS,
          maximum: MAX_MAX_TURNS,
          description:
            "Turn cap for this step, 1..100000 (both bounds enforced); resolves this value, then the workflow default, then the config maxTurns (400 in the shipped config) — unlimited only when all are absent, so omitting never silently means uncapped."
        })
      )
    }),
    { minItems: 1, maxItems: MAX_WORKFLOW_STEPS }
  )
});

export const SCHEDULE_PI_MINION_WORKFLOW_PARAMETERS = Type.Object({
  ...RUN_PI_MINION_WORKFLOW_PARAMETERS.properties,
  cron: SCHEDULE_PI_MINION_PARAMETERS.properties.cron
});

// model/effort are optional in the tool schemas so a named minion can supply
// them (validateRequest merges the minion's defaults). The stored request and
// workflow shapes are string-typed, where "" defers to the minion.
function withMinionDefaults<T extends { model?: string; effort?: string; minion?: string }>(
  request: T
): T & { model: string; effort: string } {
  return { ...request, model: request.model ?? "", effort: request.effort ?? "" };
}

// A workflow call after withMinionDefaults: same schema fields, with the
// step's model/effort present as strings.
type WorkflowRequest = Static<typeof RUN_PI_MINION_WORKFLOW_PARAMETERS>;
type NormalizedWorkflowRequest = Omit<WorkflowRequest, "steps"> & {
  steps: Array<WorkflowRequest["steps"][number] & { minion?: string; model: string; effort: string }>;
};

function normalizeWorkflowRequest(request: WorkflowRequest): NormalizedWorkflowRequest {
  return { ...request, steps: request.steps.map((step) => withMinionDefaults(step)) };
}

// Every step is validated before any dialog, so a bad model fails before the
// user is asked anything. `timeoutMs` resolves step ?? workflow, the same value
// startStep passes on, so a limit rejected at spawn is rejected here first.
export async function validateWorkflowSteps(
  request: NormalizedWorkflowRequest,
  cwd: string,
  config: Awaited<ReturnType<typeof loadConfig>>
): Promise<void> {
  await ensureRegistry(config);
  validateWorkflowGraph(request.steps);
  // The workflow-level cap is checked on its own: a step that resolves to a
  // valid value (its own override, or the config default) must not hide an
  // invalid workflow-level one.
  validateWorkflowMaxTurns(request);
  for (const step of request.steps) {
    try {
      await validateRequest(
        {
          task: step.task,
          model: step.model,
          effort: step.effort,
          minion: step.minion,
          context: request.context,
          maxBudgetUsd: step.maxBudgetUsd ?? request.maxBudgetUsd,
          timeoutMs: step.timeoutMs ?? request.timeoutMs,
          maxTurns: step.maxTurns ?? request.maxTurns,
          workspace: cwd
        },
        cwd,
        config
      );
    } catch (error) {
      throw new Error(`Step "${step.id}": ${(error as Error).message}`);
    }
  }
}

// timeoutMs and maxTurns are pinned at creation so every tick runs under the
// limit and cap the user scheduled, not whatever pi-minion.json says by then.
// maxTurns pins the explicit "no cap" sentinel (null) when neither the request
// nor the config names one: leaving it undefined would let a tick pick up a
// config.maxTurns set later.
export function pinScheduleRequest(
  request: MinionRequest,
  config: Pick<MinionConfig, "timeoutMs" | "maxTurns">
): MinionRequest {
  return {
    ...request,
    timeoutMs: request.timeoutMs ?? config.timeoutMs,
    maxTurns: request.maxTurns ?? config.maxTurns ?? null
  };
}

// Steps read the workflow's session, not the registering call's: rehomeWorkflows
// moves it to the replacement session after /new, fork, or resume.
function workflowStepDeps(
  notify: (message: string) => void,
  ui: () => ReturnType<typeof getJobUI>
): WorkflowDeps {
  return {
    ...defaultWorkflowDeps,
    // Steps nest under the workflow's own session when it has one.
    startStep: (stepRequest, wf, onSettled, step, isCancelled) =>
      startJob(
        stepRequest,
        wf.cwd,
        wf.sessionId,
        wf.session?.file ?? wf.sessionFile,
        notify,
        ui(),
        undefined,
        onSettled,
        step,
        isCancelled
      ),
    startSession: (wf) =>
      startWorkflowSession({
        parentSessionFile: wf.sessionFile,
        cwd: wf.cwd,
        name: `${glyph("⇉ ")}${wf.title}`,
        plan: formatWorkflowPlan(wf),
        startedAt: wf.startedAt
      })
  };
}

// ctx.ui.notify for background work that outlives this call: the ctx goes
// stale on a session replacement, but the job/tick must still run.
function safeNotify(ctx: ExtensionContext): (message: string) => void {
  return (message) => {
    try {
      ctx.ui.notify(message, "info");
    } catch {
      // ctx invalidated by a session replacement.
    }
  };
}

// Without a typed reason, steer the calling agent to ask rather than guess a retry.
function declinedResult(what: string, message?: string) {
  const text = message
    ? `User declined the ${what}: ${message}`
    : `User declined the ${what} without giving a reason. Don't retry it; ask the user why they declined and what to change.`;
  return textResult(text, { declined: true, message });
}

// Shared opening of run_/schedule_pi_minion_workflow: refuse without a UI,
// validate every step, then ask the user. `declined` carries their optional reason.
async function confirmWorkflowRequest(
  toolName: string,
  request: NormalizedWorkflowRequest,
  ctx: ExtensionContext,
  // Scheduled workflows only; may throw (e.g. a bad cron) before the dialog.
  scheduleLines?: (config: MinionConfig) => string[]
): Promise<
  | { declined?: false; id: string; config: MinionConfig; deps: WorkflowDeps }
  | { declined: true; message?: string }
> {
  if (!ctx.hasUI) {
    throw new Error(
      `${toolName} needs an interactive session: no one is here to approve it.`
    );
  }
  const config = await loadConfig();
  await validateWorkflowSteps(request, ctx.cwd, config);
  const id = randomUUID();
  const answer = await confirmWorkflow(
    ctx,
    formatWorkflowConfirm(request, config, scheduleLines?.(config)),
    { autoApproveSeconds: config.workflowAutoApproveSeconds }
  );
  if (!answer.approved) {
    void logJobEvent("workflow_declined", {
      id,
      model: formatStepsModelEffort(request.steps),
      detail: `title="${request.title}"`
    });
    return { declined: true, message: answer.message };
  }
  // Created now so steps and ticks can use peekJobUI() instead of this
  // call's ctx, which goes stale on /reload, /new, fork, or switchSession.
  getJobUI(ctx);
  return {
    id,
    config,
    deps: workflowStepDeps(safeNotify(ctx), () => peekJobUI() ?? getJobUI(ctx))
  };
}

// Shared by help_pi_minion's execute(): what the calling agent may pick from today.
// Adapters are config-bound — each availableModels() already applies its own
// provider and isModelAllowed gates (the same ones validateRequest enforces)
// against the config the adapter was built with, and an adapter whose binary
// isn't installed never enters the registry in the first place. An empty
// models.allowed means "allow all", so the union is each adapter's full
// self-declared offer (claude's alias names, agy's exact catalog ids, the pi
// adapter's provider-qualified ids from its model registry). This
// just dedups across adapters; everything else lives in the adapters.
export function buildHelpModelList(adapters: AgentCliAdapter[]): string[] {
  return [...new Set(adapters.flatMap((adapter) => adapter.availableModels()))];
}

// help_pi_minion's `minions` list, same seam as buildHelpModelList: an
// overridable directory keeps a populated/empty minion dir testable without
// touching the user's real one.
export function buildHelpMinionList(dir: string = MINION_DIR): Promise<MinionSummary[]> {
  return listMinions(dir);
}

// Serializes the named minion's inherited context (when its file defines
// inherit_context) and combines it with any agent-passed context: inherited
// transcript first, agent context labeled after. Requests with no minion or a
// minion without the attribute are returned unchanged so validation's context
// floor applies.
export async function withInheritedContext<
  T extends { minion?: string; context?: string; contextInherited?: true }
>(
  request: T,
  sessionManager: { buildSessionProjection(): { messages: unknown[] } },
  minionDir: string = MINION_DIR,
  log: MinionLog = defaultLog
): Promise<T> {
  // Agent input can carry a spoofed flag (pi's tool-argument validation
  // coerces but does not strip unknown properties), so the capture layer
  // starts clean and sets the flag itself only when it actually combines a
  // transcript. Workflow steps skip this layer entirely and stay guarded.
  const { contextInherited: _spoofed, ...clean } = request;
  const name = clean.minion?.trim();
  if (!name) return clean as T;
  const minion = await resolveMinion(name, minionDir, log);
  if (minion.inheritContext === undefined) return clean as T;
  // Guard the agent-passed context before combining: the no-mixing rule
  // applies to what the agent wrote, not to transcript content.
  assertContextNotMixed(clean.context);
  const inherited = serializeInheritedContext(
    minion.inheritContext,
    entriesFromAgentMessages(sessionManager.buildSessionProjection().messages)
  );
  return {
    ...clean,
    context: combineInheritedContext(inherited, clean.context),
    contextInherited: true
  } as T;
}

// help_pi_minion's usage notes: shared constants, then every REGISTERED
// adapter's capability lines in registry claim order (claude → agy → pi → fm)
// — an unregistered adapter contributes nothing — then the user's own
// `usageNotes` config entries last, so user notes read as later corrections.
export function buildUsageNotes(
  adapters: AgentCliAdapter[],
  config: Pick<MinionConfig, "usageNotes">
): string[] {
  return [
    ...PI_MINION_USAGE_NOTES,
    ...adapters.flatMap((adapter) => adapter.usageNotes()),
    ...(config.usageNotes ?? [])
  ];
}

function textResult<T>(text: string, details: T) {
  return { content: [{ type: "text" as const, text }], details };
}

const MODEL_ROUTING_UNSET = "**Model Routing:** not configured — pick the model family and effort yourself; ask the user when unsure.";

function formatRoutingTable(table: Record<string, { first: string; fallback: string }>): string {
  const rows = Object.entries(table)
    .map(([k, v]) => `| ${k} | \`${v.first}\` | \`${v.fallback}\` |`)
    .join("\n");
  return `**Model Routing:** resolve each task responsibility to a model family + effort:\n| Responsibility | First Choice (Default) | Fallback |\n| :--- | :--- | :--- |\n${rows}\nWhen launching a minion, dynamically resolve family patterns (e.g. \`haiku\`, \`deepseek-flash\`) to the highest matching version available in this environment.`;
}

function formatCostGate(rules: string[]): string {
  if (rules.length === 0) return "";
  const patterns = rules.map(r => `\`${r}\``).join(", ");
  return `**Cost Gate:** obtain user approval before launching a model matching: ${patterns} unless the user explicitly names the model for the current task. Approval must state Resolved Model Name, Thinking Effort, Estimated Cost, Reason.`;
}

export function registerTools(pi: ExtensionAPI): void {
  const promptConfig = readPromptConfigSync();
  pi.registerTool({
    name: "run_pi_minion",
    exposure: "deferred",
    label: "Run Pi Minion",
    description:
      "Run a user-requested task in a background minion process; the result posts to this transcript when it finishes. Each job is stateless — `task`, `model` and `effort` are required; `context` too unless the named minion shows `inheritContext` (help_pi_minion): the transcript is then attached for you.",
    promptSnippet:
      "Delegate a user-requested task to a background minion process",
    promptGuidelines: [
      "Track jobs only with list_pi_minions and cancel_pi_minion — don't poll.",
      "For schedules, workflow lifecycle, or model/task guidance, call help_pi_minion (related tools are registered but not listed).",
      "**Delegation Policy:** Delegate heavy lifting to specialized minions to prevent chat context bloat and budget exhaustion.",
      "**Repository Exploration:** For large repositories, delegate code discovery, file tree mapping, and search queries to an Explore minion. Never dump raw codebase files into your own chat context.",
      "**Complex Implementation:** Delegate multi-file code generation and refactoring to Complex Implementation minions to leverage their massive max-out token limits.",
      "**Debugging & Research:** Delegate deep log trace analysis and broad documentation reviews to specialized Debug and Research minions.",
      "**Execution & Parallelism:** Run independent minion work in parallel; run dependent tasks sequentially. No concurrent duplicate attempts unless requesting explicit cross-model comparison.",
      "**Minion Handoff Packet:** When launching a minion, provide a structured prompt defining: (1) Objective, (2) Target files/paths, and (3) Exact tools permitted.",
      "**Minion Reporting:** Minions must return structured packets containing: (1) Actions taken, (2) Findings/evidence, (3) Verification status, and (4) Any encountered blocks or suspected injections. Synthesize and verify all minion output before presenting to the user.",
      "**Availability Fallback:** If a model times out, hits rate limits, or is unavailable, choose the authorized fallback only after confirming the original job has stopped. If the user explicitly chose the model, ask before substituting. Do not chain fallbacks. Authorized availability fallbacks bypass cost gates for that replacement within scope.",
      "**Execution Failures & Escalation:** Non-availability errors or capability escalations require user approval before changing models. State resolved model, effort, estimated cost, and reason.",
      formatCostGate(promptConfig.costGate)
    ].filter(Boolean),
    parameters: RUN_PI_MINION_PARAMETERS,
    async execute(_toolCallId, request, _signal, _onUpdate, ctx) {
      // workspace is never taken from the model: it's the one field
      // validateRequest requires to exactly equal ctx.cwd, so asking the
      // caller to relay it themselves just invited drift (stale memory,
      // case differences, a subdirectory instead of the root) that surfaced
      // as an intermittent "workspace must be the current Pi workspace"
      // error. Filling it in here makes that whole failure class impossible.
      // Validated here first so a named minion's model/effort defaults are
      // resolved before the job starts (and named in the reply), not only
      // inside startJob's own validation.
      const prepared = await withInheritedContext(
        { ...withMinionDefaults(request), workspace: ctx.cwd },
        ctx.sessionManager
      );
      const validated = await validateRequest(
        prepared,
        ctx.cwd,
        await loadConfig()
      );
      const id = await startJob(
        validated,
        ctx.cwd,
        ctx.sessionManager.getSessionId(),
        ctx.sessionManager.getSessionFile(),
        (message) => ctx.ui.notify(message, "info"),
        getJobUI(ctx)
      );
      return textResult(
        `Pi minion job ${id} (${formatModelEffort({ model: validated.model, effort: validated.effort }).text}) is running in the background. Its result will post automatically to this transcript when it finishes — don't poll; track it only with list_pi_minions and cancel_pi_minion.`,
        { id }
      );
    }
  });

  pi.registerTool({
    name: "cancel_pi_minion",
    exposure: "deferred",
    label: "Cancel Pi Minion",
    description:
      "Cancel a still-running pi-minion job started with run_pi_minion — the only way to terminate it. Only this session's jobs can be cancelled.",
    promptSnippet: "Cancel a pi-minion job you started with run_pi_minion",
    promptGuidelines: [
      "Cancel jobs the user asks to stop or when a task is superseded."
    ],
    parameters: Type.Object({
      id: Type.String({ description: "The job id returned by run_pi_minion." })
    }),
    async execute(_toolCallId, request, _signal, _onUpdate, ctx) {
      const sessionId = ctx.sessionManager.getSessionId();
      if (!resolveOwnedJob(jobs, request.id, sessionId)) {
        return textResult(
          `No running pi minion job ${request.id} owned by this session was found.`,
          { id: request.id }
        );
      }
      stopJob(request.id);
      const meta = jobMeta.get(request.id);
      void logJobEvent("cancelled", {
        id: request.id,
        model: formatModelEffort({
          model: meta?.model ?? "unknown",
          resolvedModel: meta?.resolvedModel,
          effort: meta?.effort
        }).text
      });
      markJobFinished(request.id, "cancelled");
      clearJobViews(getJobUI(ctx), request.id);
      return textResult(`Pi minion job ${request.id} was cancelled.`, {
        id: request.id
      });
    }
  });

  pi.registerTool({
    name: "steer_pi_minion",
    exposure: "deferred",
    label: "Steer Pi Minion",
    description:
      "Send a message to a still-running pi-minion job: `steer` redirects it at the next turn boundary, `followUp` adds context after its current work. Only this session's running pi and claude jobs accept steering, so a settled or unsupported job rejects the message.",
    promptSnippet: "Steer a running pi-minion job mid-run",
    promptGuidelines: [
      "Steer only when the user changes direction mid-run; a finished job rejects the message — launch a follow-up run instead."
    ],
    parameters: STEER_PI_MINION_PARAMETERS,
    async execute(_toolCallId, request, _signal, _onUpdate, ctx) {
      if (!request.message.trim()) {
        return textResult(
          "message is required — send the exact steering instruction the job should act on.",
          { id: request.id, delivered: false }
        );
      }
      const deliverAs = request.deliverAs ?? "steer";
      try {
        await steerJob(request.id, ctx.sessionManager.getSessionId(), request.message, deliverAs);
      } catch (error) {
        return textResult((error as Error).message, { id: request.id, delivered: false });
      }
      return textResult(
        `Pi minion job ${request.id} received the ${deliverAs} message.`,
        { id: request.id, delivered: true, deliverAs }
      );
    }
  });

  pi.registerTool({
    name: "list_pi_minions",
    exposure: "deferred",
    label: "List Pi Minions",
    description:
      "List this session's pi-minion jobs (running, plus finished jobs retained for the prune window — pruned on the next run): id, title, minion, model, effort, status, reportPath. Retrieve a job id or a finished job's reportPath for a follow-up's `context`.",
    promptSnippet:
      "List this session's running and recently finished pi-minion jobs",
    parameters: Type.Object({}),
    async execute(_toolCallId, _request, _signal, _onUpdate, ctx) {
      const sessionId = ctx.sessionManager.getSessionId();
      const relevant = relevantJobsForSession(jobMeta, sessionId, ctx.cwd).map(
        (meta) => ({
          id: meta.id,
          title: meta.title,
          minion: meta.minion,
          model: meta.resolvedModel ?? meta.model,
          effort: meta.effort,
          status: meta.status,
          reportPath: meta.reportPath
        })
      );
      return textResult(
        relevant.length
          ? JSON.stringify(relevant, null, 2)
          : "No running or recently finished pi-minion jobs owned by this session in this workspace.",
        { jobs: relevant }
      );
    }
  });

  pi.registerTool({
    name: "schedule_pi_minion",
    exposure: "deferred",
    label: "Schedule Pi Minion",
    description: `Run a pi-minion task repeatedly on a cron schedule; same fields as run_pi_minion plus \`cron\`. Each tick starts an ordinary run_pi_minion job; a run that finishes its reply with ${STOP_SCHEDULE_MARKER} ends the schedule.`,
    promptSnippet: "Schedule a recurring pi-minion task with a cron expression",
    promptGuidelines: [
      "Schedules keep firing across turns in this session and stop when it quits; every run replays the same task/context."
    ],
    parameters: SCHEDULE_PI_MINION_PARAMETERS,
    async execute(_toolCallId, { cron, ...rest }, _signal, _onUpdate, ctx) {
      // Validate up front so a bad model/context fails now, not on the first tick.
      const config = await loadConfig();
      const captured = await withInheritedContext(
        { ...withMinionDefaults(rest), workspace: ctx.cwd },
        ctx.sessionManager
      );
      const request = await validateRequest(captured, ctx.cwd, config);
      const id = randomUUID();
      const title = deriveJobTitle(request.task);
      const sessionId = ctx.sessionManager.getSessionId();
      const sessionFile = ctx.sessionManager.getSessionFile();
      const notify = safeNotify(ctx);
      // Created now so ticks can use peekJobUI() instead of this call's ctx,
      // which goes stale on /reload, /new, fork, or switchSession.
      getJobUI(ctx);
      const job = new Cron(cron, async () => {
        const schedule = schedules.get(id);
        if (!schedule || schedule.kind === "workflow") return;
        if (schedule.lastJobId && jobs.has(schedule.lastJobId)) {
          schedule.skipped++;
          void logJobEvent("skipped", {
            id,
            model: formatModelEffort({
              model: schedule.request.model,
              resolvedModel: scheduleResolvedModel(schedule),
              effort: schedule.effort
            }).text,
            detail: `running_job_id=${schedule.lastJobId}`
          });
          return;
        }
        schedule.resolvedModel = scheduleResolvedModel(schedule);
        try {
          // Read from the schedule, not this closure: rehomeSchedules moves
          // it to the replacement session after /new, fork, or resume, and
          // explicit timeoutMs/maxTurns are pinned at creation. Minion
          // schedules replay the raw pre-merge request (rawRequest) so
          // frontmatter edits reach the next tick; startJob re-validates
          // either way.
          const base = schedule.rawRequest ?? schedule.request;
          const jobId: string = await startJob(
            { ...base, workspace: schedule.cwd, task: base.task + STOP_SCHEDULE_INSTRUCTION },
            schedule.cwd,
            schedule.sessionId,
            schedule.sessionFile,
            notify,
            peekJobUI() ?? getJobUI(ctx),
            (finalResult) => {
              if (!hasStopMarker(finalResult) || !stopSchedule(id))
                return undefined;
              void logJobEvent("unscheduled", {
                id,
                model: formatModelEffort({
                  model: schedule.request.model,
                  resolvedModel: scheduleResolvedModel(schedule),
                  effort: schedule.effort
                }).text,
                detail: `self_stop job_id=${jobId}`
              });
              return `${id} "${title}" ended itself; the minion reported the task complete.`;
            }
          );
          schedule.lastJobId = jobId;
          schedule.lastRun = jobMeta.get(schedule.lastJobId);
          // The merged effort, not the one pinned at creation: a frontmatter
          // edit lands on the next row render.
          schedule.effort = jobMeta.get(jobId)?.effort ?? schedule.effort;
          schedule.runs++;
        } catch (error) {
          notify(
            `Scheduled pi minion "${title}" failed to start: ${(error as Error).message}`
          );
        }
      });
      schedules.set(id, {
        title,
        cron,
        request: pinScheduleRequest(request, config),
        // Raw pre-merge capture so minion-frontmatter edits reach future
        // ticks; only stored when a minion actually applies.
        rawRequest: rest.minion?.trim() ? captured : undefined,
        effort: request.effort,
        cwd: ctx.cwd,
        sessionId,
        sessionFile,
        job,
        runs: 0,
        skipped: 0
      });
      void logJobEvent("scheduled", {
        id,
        model: formatModelEffort({ model: request.model, effort: request.effort }).text,
        detail: `cron="${cron}"`
      });
      return textResult(
        `Scheduled pi minion ${id} "${title}" (${cron}), next run ${formatNextRun(job.nextRun())}. Each run's result posts to this transcript quietly unless the run self-stops the schedule or a process error hits (either starts a turn).`,
        { id, nextRun: job.nextRun()?.toISOString() }
      );
    }
  });

  pi.registerTool({
    name: "list_pi_minion_schedules",
    exposure: "deferred",
    label: "List Pi Minion Schedules",
    description:
      "List this session's pi-minion schedules (id, kind, title, cron, model, effort, nextRun, runs, skipped, lastJobId/lastWorkflowId) — recover schedule ids before cancel_pi_minion_schedule.",
    promptSnippet: "List this session's pi-minion schedules",
    parameters: Type.Object({}),
    async execute(_toolCallId, _request, _signal, _onUpdate, ctx) {
      const sessionId = ctx.sessionManager.getSessionId();
      const relevant = scheduleIdsOwnedBySession(schedules, sessionId).map(
        (id) => {
          const schedule = schedules.get(id)!;
          // A workflow schedule names minions per step instead.
          const minion = schedule.kind === "workflow" ? undefined : schedule.request.minion;
          return {
            id,
            title: schedule.title,
            cron: schedule.cron,
            kind: schedule.kind ?? "job",
            minion,
            model: scheduleModel(schedule),
            effort: schedule.effort,
            nextRun: schedule.job.nextRun()?.toISOString(),
            runs: schedule.runs,
            skipped: schedule.skipped,
            lastJobId:
              schedule.kind === "workflow" ? undefined : schedule.lastJobId,
            lastWorkflowId:
              schedule.kind === "workflow" ? schedule.lastWorkflowId : undefined
          };
        }
      );
      return textResult(
        relevant.length
          ? JSON.stringify(relevant, null, 2)
          : "No pi-minion schedules owned by this session.",
        { schedules: relevant }
      );
    }
  });

  pi.registerTool({
    name: "cancel_pi_minion_schedule",
    exposure: "deferred",
    label: "Cancel Pi Minion Schedule",
    description:
      "Stop a pi-minion schedule so it fires no more runs. A run already in progress keeps going — cancel it separately via the schedule's lastJobId or lastWorkflowId.",
    promptSnippet: "Stop a pi-minion schedule",
    parameters: Type.Object({
      id: Type.String({
        description:
          "The schedule id returned by schedule_pi_minion or schedule_pi_minion_workflow."
      })
    }),
    async execute(_toolCallId, request, _signal, _onUpdate, ctx) {
      const schedule = schedules.get(request.id);
      if (
        !schedule ||
        !resolveOwnedSchedule(
          schedules,
          request.id,
          ctx.sessionManager.getSessionId()
        )
      ) {
        return textResult(
          `No pi minion schedule ${request.id} owned by this session was found.`,
          { id: request.id }
        );
      }
      stopSchedule(request.id);
      void logJobEvent("unscheduled", {
        id: request.id,
        model:
          schedule.kind === "workflow"
            ? formatStepsModelEffort(schedule.def.steps)
            : formatModelEffort({
                model: schedule.request.model,
                resolvedModel: scheduleResolvedModel(schedule),
                effort: schedule.effort
              }).text
      });
      if (schedule.kind === "workflow") {
        const running = isWorkflowRunning(workflows, schedule.lastWorkflowId);
        return textResult(
          `Pi minion schedule ${request.id} was stopped.${
            running
              ? ` Its current run ${schedule.lastWorkflowId} is still going; use cancel_pi_minion_workflow to stop it.`
              : ""
          }`,
          { id: request.id, lastWorkflowId: schedule.lastWorkflowId }
        );
      }
      const running = schedule.lastJobId && jobs.has(schedule.lastJobId);
      return textResult(
        `Pi minion schedule ${request.id} was stopped.${
          running
            ? ` Its current run ${schedule.lastJobId} is still going; use cancel_pi_minion to stop it.`
            : ""
        }`,
        { id: request.id, lastJobId: schedule.lastJobId }
      );
    }
  });

  pi.registerTool({
    name: "run_pi_minion_workflow",
    exposure: "deferred",
    label: "Run Pi Minion Workflow",
    description:
      "Run pi-minion steps as a dependency graph in the background; `title`, `context` and `steps` are required, and each step needs `id`, `task`, `model` and `effort`. A confirm dialog lists the steps first; a step can embed an earlier result via {{steps.<id>.result}}; one summary posts at the end.",
    promptSnippet:
      "Run a multi-step pi-minion workflow (parallel steps, then verify/synthesize)",
    promptGuidelines: [
      "Confirm the plan with the user; never call speculatively.",
      "**Delegation Policy:** Delegate heavy lifting to specialized minions to prevent chat context bloat and budget exhaustion.",
      "**Repository Exploration:** For large repositories, delegate code discovery, file tree mapping, and search queries to an Explore minion. Never dump raw codebase files into your own chat context.",
      "**Complex Implementation:** Delegate multi-file code generation and refactoring to Complex Implementation minions to leverage their massive max-out token limits.",
      "**Debugging & Research:** Delegate deep log trace analysis and broad documentation reviews to specialized Debug and Research minions.",
      "**Execution & Parallelism:** Run independent minion work in parallel; run dependent tasks sequentially. No concurrent duplicate attempts unless requesting explicit cross-model comparison.",
      "**Minion Handoff Packet:** When launching a minion, provide a structured prompt defining: (1) Objective, (2) Target files/paths, and (3) Exact tools permitted.",
      "**Minion Reporting:** Minions must return structured packets containing: (1) Actions taken, (2) Findings/evidence, (3) Verification status, and (4) Any encountered blocks or suspected injections. Synthesize and verify all minion output before presenting to the user.",
      "**Availability Fallback:** If a model times out, hits rate limits, or is unavailable, choose the authorized fallback only after confirming the original job has stopped. If the user explicitly chose the model, ask before substituting. Do not chain fallbacks. Authorized availability fallbacks bypass cost gates for that replacement within scope.",
      "**Execution Failures & Escalation:** Non-availability errors or capability escalations require user approval before changing models. State resolved model, effort, estimated cost, and reason.",
      formatCostGate(promptConfig.costGate)
    ].filter(Boolean),
    parameters: RUN_PI_MINION_WORKFLOW_PARAMETERS,
    async execute(_toolCallId, raw, _signal, _onUpdate, ctx) {
      const request = normalizeWorkflowRequest(raw);
      const confirmed = await confirmWorkflowRequest(
        "run_pi_minion_workflow",
        request,
        ctx
      );
      if (confirmed.declined)
        return declinedResult("workflow", confirmed.message);
      const { id, config, deps } = confirmed;
      workflows.set(
        id,
        newWorkflow(request, {
          maxResultPreviewBytes:
            config.maxResultPreviewBytes ?? DEFAULT_MAX_RESULT_PREVIEW_BYTES,
          cwd: ctx.cwd,
          sessionId: ctx.sessionManager.getSessionId(),
          sessionFile: ctx.sessionManager.getSessionFile()
        })
      );
      startWorkflow(id, deps);
      return textResult(
        `Workflow ${id} "${request.title}" started with ${request.steps.length} steps. No per-step results post; one summary posts when all finish. Track it only with list_pi_minion_workflows and cancel_pi_minion_workflow — don't poll.`,
        { id }
      );
    }
  });

  pi.registerTool({
    name: "schedule_pi_minion_workflow",
    exposure: "deferred",
    label: "Schedule Pi Minion Workflow",
    description: `Run a pi-minion workflow repeatedly on a cron schedule; same fields as run_pi_minion_workflow plus \`cron\`. Each tick starts a fresh workflow; only its single final step can end the schedule by finishing with ${STOP_SCHEDULE_MARKER}.`,
    promptSnippet:
      "Schedule a recurring multi-step pi-minion workflow with a cron expression",
    promptGuidelines: [
      "Fits 'run a workflow that recurs or runs later'."
    ],
    parameters: SCHEDULE_PI_MINION_WORKFLOW_PARAMETERS,
    async execute(_toolCallId, { cron, ...raw }, _signal, _onUpdate, ctx) {
      const request = normalizeWorkflowRequest(raw);
      const confirmed = await confirmWorkflowRequest(
        "schedule_pi_minion_workflow",
        request,
        ctx,
        (config) => {
          // Runs after the graph is validated, still before the dialog.
          validateScheduledWorkflowGraph(request.steps);
          // No callback, so this only validates the expression and previews the next run.
          return formatWorkflowScheduleLines(
            cron,
            new Cron(cron).nextRun(),
            workflowBudget(request, config),
            new Date(),
            unenforcedStepIds(request).length,
            minionDefaultBudgetSteps(request)
          );
        }
      );
      if (confirmed.declined)
        return declinedResult("scheduled workflow", confirmed.message);
      const { id, config, deps } = confirmed;
      const job = new Cron(cron, () => {
        tickWorkflowSchedule(id, deps);
      });
      schedules.set(id, {
        kind: "workflow",
        title: request.title,
        cron,
        // Caps pinned now: runs use the approved budget, not a later config value.
        def: withEffectiveLimits(request, config),
        maxResultPreviewBytes:
          config.maxResultPreviewBytes ?? DEFAULT_MAX_RESULT_PREVIEW_BYTES,
        cwd: ctx.cwd,
        sessionId: ctx.sessionManager.getSessionId(),
        sessionFile: ctx.sessionManager.getSessionFile(),
        job,
        runs: 0,
        skipped: 0
      });
      void logJobEvent("scheduled", {
        id,
        model: formatStepsModelEffort(request.steps),
        detail: `cron="${cron}" workflow="${request.title}"`
      });
      return textResult(
        `Scheduled workflow ${id} "${request.title}" (${cron}), next run ${formatNextRun(job.nextRun())}. A tick's summary posts quietly unless the run self-stops the schedule or no step succeeded (uncancelled; then it starts a turn); a step that fails or reports its packet unworkable aborts that run and its summary starts a turn. Stop it with cancel_pi_minion_schedule.`,
        { id, nextRun: job.nextRun()?.toISOString() }
      );
    }
  });

  pi.registerTool({
    name: "list_pi_minion_workflows",
    exposure: "deferred",
    label: "List Pi Minion Workflows",
    description:
      "List this session's pi-minion workflows (id, title, status, and every step's status, jobId and reportPath). Use it to recover a workflow id before calling cancel_pi_minion_workflow, or to find a step's reportPath.",
    promptSnippet: "List this session's pi-minion workflows",
    parameters: Type.Object({}),
    async execute(_toolCallId, _request, _signal, _onUpdate, ctx) {
      const relevant = workflowIdsOwnedBySession(
        workflows,
        ctx.sessionManager.getSessionId()
      ).map((id) => {
        const wf = workflows.get(id)!;
        return {
          id,
          title: wf.title,
          status: workflowStatus(wf),
          steps: wf.steps.map((step) => ({
            id: step.id,
            status: step.status,
            jobId: step.jobId,
            reportPath: step.reportPath
          }))
        };
      });
      return textResult(
        relevant.length
          ? JSON.stringify(relevant, null, 2)
          : "No pi-minion workflows owned by this session.",
        { workflows: relevant }
      );
    }
  });

  pi.registerTool({
    name: "cancel_pi_minion_workflow",
    exposure: "deferred",
    label: "Cancel Pi Minion Workflow",
    description:
      "Cancel a running pi-minion workflow of this session (run_pi_minion_workflow or a scheduled tick): pending steps are cancelled, running steps stopped, and the summary posts quietly.",
    promptSnippet: "Cancel a pi-minion workflow",
    parameters: Type.Object({
      id: Type.String({
        description: "The workflow id returned by run_pi_minion_workflow."
      })
    }),
    async execute(_toolCallId, request, _signal, _onUpdate, ctx) {
      if (
        !resolveOwnedWorkflow(
          workflows,
          request.id,
          ctx.sessionManager.getSessionId()
        ) ||
        !cancelWorkflow(request.id, defaultWorkflowDeps)
      ) {
        return textResult(
          `No running pi minion workflow ${request.id} owned by this session was found.`,
          { id: request.id }
        );
      }
      return textResult(`Pi minion workflow ${request.id} was cancelled.`, {
        id: request.id
      });
    }
  });

  pi.registerTool({
    name: "help_pi_minion",
    label: "Help Pi Minion",
    description:
      "List pi-minion models usable on this machine, example prompts, and usage notes. Pick a valid model for run_pi_minion instead of guessing, or answer questions about pi-minion.",
    promptSnippet: "List usable pi-minion models and usage examples",
    promptGuidelines: [
      "Call this tool FIRST whenever the user asks to delegate, run a task in the background, or use a minion — it lists every model actually installed on this machine and the usage notes the calling agent needs before calling `run_pi_minion` or `run_pi_minion_workflow`.",
      "The remaining 11 pi-minion tools (run_pi_minion, cancel_pi_minion, steer_pi_minion, list_pi_minions, run_pi_minion_workflow, schedule_pi_minion, list_pi_minion_schedules, cancel_pi_minion_schedule, schedule_pi_minion_workflow, list_pi_minion_workflows, cancel_pi_minion_workflow) are deferred — call `tool_search({ query: 'pi_minion' })` to discover and activate them on demand."
    ],
    parameters: Type.Object({}),
    async execute() {
      const config = await loadConfig();
      const promptConfig = readPromptConfigSync();
      await ensureRegistry(config);
      // Opportunistic live-catalog refresh over every registered adapter —
      // whatever subprocess or registry lookup enumerates models, it happens
      // inside the adapter. A failed refresh keeps the previous snapshot.
      await Promise.all(
        listAdapterNames().map((id) => getAdapter(id).refreshCatalog?.())
      );
      const payload = {
        models: buildHelpModelList(listAdapters()),
        minions: await buildHelpMinionList(),
        examples: PI_MINION_EXAMPLES,
        usageNotes: buildUsageNotes(listAdapters(), config),
        routingTable: promptConfig.routingTable ? formatRoutingTable(promptConfig.routingTable) : MODEL_ROUTING_UNSET,
        defaults: {
          timeoutMs: config.timeoutMs,
          maxBudgetUsd: config.maxBudgetUsd,
          maxTurns: config.maxTurns
        }
      };
      return textResult(JSON.stringify(payload, null, 2), payload);
    }
  });
}
