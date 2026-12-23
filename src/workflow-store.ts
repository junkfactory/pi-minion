import { pathToFileURL } from "node:url";
import type { MinionConfig } from "./adapters/types.js";
import { MAX_MAX_TURNS, MIN_MAX_TURNS, isValidMaxTurns } from "./config.js";
import { resolveAdapterForModel } from "./adapters/registry.js";
import type {
  ConfirmLine,
  StepRunStats,
  WorkflowConfirm,
  WorkflowStepStatus,
  WorkflowWidgetStatus
} from "./minion.ui.js";
import { formatTokenUsage } from "./minion.ui.js";
import { deriveJobTitle, formatCostUsd, formatDurationMs, truncateResultForContext } from "./format.js";
import { glyph } from "./glyphs.js";
import type { WorkflowSession } from "./child-session.js";
import { jobMeta } from "./job-store.js";
import { formatNextRun } from "./schedule-store.js";
import { formatModelEffort, formatStepModelLabel } from "./model-display.js";

export const MAX_WORKFLOW_STEPS = 10;
export const MAX_PARALLEL_STEPS = 4;

// Lets a step refuse a packet it cannot work as specified: the runner then
// aborts the whole run instead of letting dependent (or parallel) steps build
// on work whose premise is gone. Mirrors schedule-store.ts's stop marker.
export const STEP_BLOCKED_MARKER = "[[STEP_BLOCKED]]";
export const STEP_BLOCKED_INSTRUCTION = `\n\nIf this task as specified cannot be done — the packet is wrong (its constraints contradict each other, the files or assumptions it names are missing, or the work does not fit the stated limits) — do not improvise: put a one-line reason on the second-to-last line of your final reply and ${STEP_BLOCKED_MARKER} alone on the last line. Otherwise never write it; a reply that completed the task must not carry the marker. When you do use it, it is the very last line of the reply: write nothing after it.`;

export type WorkflowStepDef = {
  id: string;
  // May contain {{steps.<id>.result}}; each referenced id must be in dependsOn.
  task: string;
  // "" defers to `minion`'s frontmatter default (see tools.ts's
  // withMinionDefaults): validateRequest merges it before the step spawns.
  model: string;
  effort: string;
  // Named specialized minion: supplies the step's prompt and any model/effort/
  // limits this step omits. Persisted with the step so ticks replay it.
  minion?: string;
  dependsOn?: string[];
  maxBudgetUsd?: number;
  timeoutMs?: number;
  // Omitted = unlimited, like MinionRequest.maxTurns. null = a scheduled run's
  // pinned "no cap" (see withEffectiveLimits).
  maxTurns?: number | null;
};

export type WorkflowDef = {
  title: string;
  context: string;
  maxBudgetUsd?: number;
  timeoutMs?: number;
  // Same null sentinel as WorkflowStepDef.maxTurns.
  maxTurns?: number | null;
  steps: WorkflowStepDef[];
};

export type WorkflowStep = Omit<WorkflowStepDef, "dependsOn"> & {
  dependsOn: string[];
  status: WorkflowStepStatus;
  jobId?: string;
  reportPath?: string;
  // The step's full final result, kept to fill later steps' placeholders.
  result?: string;
} & Partial<StepRunStats>;

// Session-lifetime only (never persisted), like schedules. Every step runs
// through job-runner.ts's startJob(), so a step is an ordinary job
// everywhere else (widget, picker, modal, result post, child session).
export type MinionWorkflow = {
  title: string;
  context: string;
  maxBudgetUsd?: number;
  timeoutMs?: number;
  // Same null sentinel as WorkflowDef.maxTurns.
  maxTurns?: number | null;
  // pi-minion.json's maxResultPreviewBytes at creation.
  maxResultPreviewBytes: number;
  cwd: string;
  sessionId: string;
  sessionFile?: string;
  steps: WorkflowStep[];
  startedAt: number;
  cancelled: boolean;
  finishedAt?: number;
  // Set by the one abort a run gets: the first step to fail or report its
  // packet unworkable cancels the rest and posts the summary itself, so later
  // failures (and any pending step) never start again.
  abortedAt?: number;
  // Set on a run started by a schedule tick: the final summary posts quietly,
  // and a final step ending its reply with the stop marker calls `stop`.
  scheduled?: { stop: () => boolean };
  // Its own /resume session (see child-session.ts's startWorkflowSession).
  session?: WorkflowSession;
  stopRequested?: boolean;
};

export const workflows = new Map<string, MinionWorkflow>();

// The one place a run is built — run_pi_minion_workflow and every schedule
// tick alike — so one-off and scheduled runs can't drift apart.
export function newWorkflow(
  def: WorkflowDef,
  env: Pick<MinionWorkflow, "maxResultPreviewBytes" | "cwd" | "sessionId" | "sessionFile" | "scheduled">
): MinionWorkflow {
  return {
    title: def.title,
    context: def.context,
    maxBudgetUsd: def.maxBudgetUsd,
    timeoutMs: def.timeoutMs,
    maxTurns: def.maxTurns,
    ...env,
    steps: def.steps.map((step) => ({ ...step, dependsOn: step.dependsOn ?? [], status: "pending" as const })),
    startedAt: Date.now(),
    cancelled: false
  };
}

// Same retention as job-store.ts's pruneJobMeta: finished workflows back
// list_pi_minion_workflows, but a frequent workflow schedule would otherwise
// grow this map for the life of the session.
export function pruneWorkflows(days: number): void {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  for (const [id, wf] of workflows) {
    if (wf.finishedAt !== undefined && wf.finishedAt < cutoff) workflows.delete(id);
  }
}

export type WorkflowStatus = "running" | "done" | "failed" | "cancelled";

const PLACEHOLDER = /\{\{\s*steps\.([a-z0-9-]+)\.result\s*\}\}/g;

export function referencedStepIds(task: string): string[] {
  return [...new Set([...task.matchAll(PLACEHOLDER)].map((match) => match[1]))];
}

// Throws a readable error for the first problem found.
export function validateWorkflowGraph(steps: WorkflowStepDef[]): void {
  if (steps.length === 0) throw new Error("A workflow needs at least one step");
  if (steps.length > MAX_WORKFLOW_STEPS) {
    throw new Error(`A workflow has at most ${MAX_WORKFLOW_STEPS} steps, got ${steps.length}`);
  }
  const ids = new Set<string>();
  for (const step of steps) {
    if (!/^[a-z0-9-]+$/.test(step.id)) {
      throw new Error(`Step id "${step.id}" must match [a-z0-9-]+`);
    }
    if (ids.has(step.id)) throw new Error(`Duplicate step id "${step.id}"`);
    ids.add(step.id);
  }
  for (const step of steps) {
    const dependsOn = step.dependsOn ?? [];
    for (const [index, dep] of dependsOn.entries()) {
      if (dependsOn.indexOf(dep) !== index) {
        throw new Error(`Step "${step.id}" lists "${dep}" in dependsOn more than once`);
      }
      if (!ids.has(dep)) throw new Error(`Step "${step.id}" depends on unknown step "${dep}"`);
      if (dep === step.id) throw new Error(`Step "${step.id}" depends on itself`);
    }
    for (const ref of referencedStepIds(step.task)) {
      if (!dependsOn.includes(ref)) {
        throw new Error(
          `Step "${step.id}" uses {{steps.${ref}.result}} but does not list "${ref}" in dependsOn`
        );
      }
    }
  }
  // Kahn's algorithm: anything never reached sits on a cycle.
  const stages = stageIds(steps);
  if (stages.flat().length < steps.length) {
    const reached = new Set(stages.flat());
    const stuck = steps.filter((step) => !reached.has(step.id)).map((step) => step.id);
    throw new Error(`Workflow steps form a dependency cycle: ${stuck.join(", ")}`);
  }
}

function stageIds(steps: Array<Pick<WorkflowStepDef, "id" | "dependsOn">>): string[][] {
  const level = new Map<string, number>();
  const stages: string[][] = [];
  let remaining = steps;
  while (remaining.length > 0) {
    const ready = remaining.filter((step) =>
      (step.dependsOn ?? []).every((dep) => level.has(dep) && level.get(dep)! < stages.length)
    );
    if (ready.length === 0) break;
    for (const step of ready) level.set(step.id, stages.length);
    stages.push(ready.map((step) => step.id));
    remaining = remaining.filter((step) => !level.has(step.id));
  }
  return stages;
}

// Topological levels: stage 0 has no dependencies, each later step sits one
// level past its deepest dependency. Display grouping only — the runner
// starts a step as soon as its own dependencies are done.
export function workflowStages(steps: Array<Pick<WorkflowStepDef, "id" | "dependsOn">>): string[][] {
  return stageIds(steps);
}

// Fills {{steps.<id>.result}} from the finished steps. A large result
// becomes a preview plus a pointer to its file, like a posted job result.
// A dependency the task never references by placeholder is appended at the
// end, so dependsOn alone still hands the step its inputs; placeholders only
// choose where a result goes. maxResultPreviewBytes is split across the
// step's dependencies so inlined results total about one preview, not one each.
export function renderStepTask(
  task: string,
  steps: ReadonlyArray<Pick<WorkflowStep, "id" | "result" | "reportPath">>,
  maxResultPreviewBytes: number,
  dependsOn: readonly string[] = []
): string {
  const perResultBytes = Math.floor(maxResultPreviewBytes / Math.max(1, new Set(dependsOn).size));
  const resultOf = (id: string): string | undefined => {
    const step = steps.find((candidate) => candidate.id === id);
    if (step?.result === undefined) return undefined;
    return step.reportPath
      ? truncateResultForContext(step.result, step.reportPath, perResultBytes)
      : step.result;
  };
  const rendered = task.replace(PLACEHOLDER, (match, id: string) => resultOf(id) ?? match);
  const referenced = new Set(referencedStepIds(task));
  const appended = dependsOn
    .filter((id) => !referenced.has(id))
    .flatMap((id) => {
      const result = resultOf(id);
      return result === undefined ? [] : [`Result of step ${id}:\n${result}`];
    });
  return appended.length ? `${rendered}\n\n${appended.join("\n\n")}` : rendered;
}

function stepBudget(
  step: Pick<WorkflowStepDef, "maxBudgetUsd">,
  def: Pick<WorkflowDef, "maxBudgetUsd">,
  config: Pick<MinionConfig, "maxBudgetUsd">
): number {
  return step.maxBudgetUsd ?? def.maxBudgetUsd ?? config.maxBudgetUsd;
}

function stepTimeout(
  step: Pick<WorkflowStepDef, "timeoutMs">,
  def: Pick<WorkflowDef, "timeoutMs">,
  config: Pick<MinionConfig, "timeoutMs">
): number {
  return step.timeoutMs ?? def.timeoutMs ?? config.timeoutMs;
}

// step ?? workflow ?? config, like the budget and the timeout: a scheduled run
// pins the config default too, so a later config edit cannot retarget a
// non-minion step (minion steps leave config-only limits undefined — see
// withEffectiveLimits). The resolved value is validated here (same bounds the
// runner enforces on a request) rather than left for a tick to reject at spawn.
function stepMaxTurns(
  step: Pick<WorkflowStepDef, "maxTurns">,
  def: Pick<WorkflowDef, "maxTurns">,
  config: Pick<MinionConfig, "maxTurns">
): number | undefined {
  validateWorkflowMaxTurns(def);
  const maxTurns = step.maxTurns ?? def.maxTurns ?? config.maxTurns;
  if (typeof maxTurns === "number" && !isValidMaxTurns(maxTurns)) {
    throw new Error(
      `maxTurns must be a whole number from ${MIN_MAX_TURNS} to ${MAX_MAX_TURNS} (omit it for no turn cap)`
    );
  }
  return maxTurns ?? undefined;
}

// The workflow-level cap is validated on its own, not only through the value a
// step resolves: a step's own maxTurns used to hide an invalid workflow-level
// one, so the definition was accepted with a cap that could never be used.
// Also the entry point for the run/validate path (tools.ts's
// validateWorkflowSteps), which rejects an invalid workflow-level cap before any
// step or dialog is reached.
export function validateWorkflowMaxTurns(def: Pick<WorkflowDef, "maxTurns">): void {
  if (typeof def.maxTurns === "number" && !isValidMaxTurns(def.maxTurns)) {
    throw new Error(
      `maxTurns must be a whole number from ${MIN_MAX_TURNS} to ${MAX_MAX_TURNS} (omit it for no turn cap)`
    );
  }
}

// pi and agy don't enforce maxBudgetUsd (adapter capabilities), so a step on
// them has no real cost ceiling. An unresolvable model counts as enforced:
// validation reports it before any dialog.
export function modelEnforcesBudget(model: string): boolean {
  try {
    return resolveAdapterForModel(model).capabilities.supportsMaxBudgetUsd;
  } catch {
    return true;
  }
}

// A minion step whose budget is not named by the step or the workflow gets it
// from the minion file (frontmatter), re-read each tick — the config default is
// not its cap, so the confirm dialog's numeric sum excludes such steps.
function isMinionDefaultBudget(
  step: Pick<WorkflowStepDef, "minion" | "maxBudgetUsd">,
  def: Pick<WorkflowDef, "maxBudgetUsd">
): boolean {
  return isMinionStep(step) && step.maxBudgetUsd === undefined && def.maxBudgetUsd === undefined;
}

// Count of minion steps whose budget comes from the minion file, for the confirm
// dialog's "minion-default" note. Enforcing steps only — steps whose adapter
// ignores the cap are already counted by unenforcedStepIds.
export function minionDefaultBudgetSteps(
  def: Pick<WorkflowDef, "steps" | "maxBudgetUsd">,
  enforces: (model: string) => boolean = modelEnforcesBudget
): number {
  return def.steps.filter((step) => isMinionDefaultBudget(step, def) && enforces(step.model)).length;
}

// Sum of the caps that are actually enforced; see unenforcedStepIds for the rest.
export function workflowBudget(
  def: WorkflowDef,
  config: Pick<MinionConfig, "maxBudgetUsd">,
  enforces: (model: string) => boolean = modelEnforcesBudget
): number {
  return def.steps
    .filter((step) => enforces(step.model) && !isMinionDefaultBudget(step, def))
    .reduce((sum, step) => sum + stepBudget(step, def, config), 0);
}

export function unenforcedStepIds(
  def: Pick<WorkflowDef, "steps">,
  enforces: (model: string) => boolean = modelEnforcesBudget
): string[] {
  return def.steps.filter((step) => !enforces(step.model)).map((step) => step.id);
}

// "budget cap $12.00", plus notes for steps whose adapter ignores the cap and
// minion steps whose budget lives in their minion file (excluded from the sum).
function formatBudgetCap(total: number, unenforced: number, minionDefault: number): string {
  const parts: string[] = [];
  if (total > 0 || (unenforced === 0 && minionDefault === 0)) parts.push(`budget cap $${total.toFixed(2)}`);
  if (unenforced > 0) parts.push(`${unenforced} step${unenforced === 1 ? "" : "s"} with no cost ceiling`);
  if (minionDefault > 0)
    parts.push(`${minionDefault} minion-default budget step${minionDefault === 1 ? "" : "s"}`);
  return parts.join(" + ");
}

const isMinionStep = (step: Pick<WorkflowStepDef, "minion">): boolean => (step.minion ?? "").trim() !== "";

// Pins each step's effective cap, timeout and turn limit (step, else workflow,
// else config) into the definition, so a schedule's later runs use what the
// user approved rather than whatever pi-minion.json says by then. Minion steps
// are the exception: their tick re-reads the minion file, and the documented
// precedence is explicit request > minion frontmatter > config, so only limits
// the definition names explicitly stay pinned there — anything left to a
// config default stays undefined, letting the tick merge frontmatter first and
// then the current config. Non-minion steps keep the pin, and a run with no cap
// anywhere pins the explicit "no cap" sentinel (null) instead of leaving it
// undefined, which would let a tick fall back to a config.maxTurns set later.
// (The runner must treat that null as a value, not an absence — see
// workflow-runner's step request.)
export function withEffectiveLimits(
  def: WorkflowDef,
  config: Pick<MinionConfig, "maxBudgetUsd" | "timeoutMs" | "maxTurns">
): WorkflowDef {
  // The workflow-level pin only feeds steps without their own pinned value,
  // i.e. minion steps: keep it explicit-only when one is present, or a config
  // default would mask that minion's frontmatter on every tick.
  const hasMinionStep = def.steps.some(isMinionStep);
  return {
    ...def,
    maxTurns: hasMinionStep ? def.maxTurns : stepMaxTurns(def, def, config) ?? null,
    steps: def.steps.map((step) => {
      const maxTurns = stepMaxTurns(step, def, config);
      if (isMinionStep(step)) {
        return {
          ...step,
          maxBudgetUsd: step.maxBudgetUsd ?? def.maxBudgetUsd,
          timeoutMs: step.timeoutMs ?? def.timeoutMs,
          maxTurns: step.maxTurns ?? def.maxTurns
        };
      }
      return {
        ...step,
        maxBudgetUsd: stepBudget(step, def, config),
        timeoutMs: stepTimeout(step, def, config),
        maxTurns: maxTurns ?? null
      };
    })
  };
}

// Steps nothing depends on: a scheduled workflow's last word, so only these
// are told they may end the schedule.
export function terminalStepIds(steps: ReadonlyArray<Pick<WorkflowStepDef, "id" | "dependsOn">>): Set<string> {
  const needed = new Set(steps.flatMap((step) => step.dependsOn ?? []));
  return new Set(steps.filter((step) => !needed.has(step.id)).map((step) => step.id));
}

// A scheduled workflow needs exactly one final step: it alone is told it can
// end the schedule with the stop marker, so "is the goal met?" has one owner.
export function validateScheduledWorkflowGraph(steps: ReadonlyArray<Pick<WorkflowStepDef, "id" | "dependsOn">>): void {
  const finals = [...terminalStepIds(steps)];
  if (finals.length !== 1) {
    throw new Error(
      `A scheduled workflow needs exactly one final step (one no other step depends on), got ${finals.length}: ${finals.join(", ")}. Add a final step that dependsOn ${finals.join(", ")} and decides whether the goal is met.`
    );
  }
}

// A schedule tick is skipped while its previous workflow is still going.
export function isWorkflowRunning(
  workflows: ReadonlyMap<string, Pick<MinionWorkflow, "finishedAt">>,
  id: string | undefined
): boolean {
  const wf = id === undefined ? undefined : workflows.get(id);
  return wf !== undefined && wf.finishedAt === undefined;
}

// The extra confirm lines for schedule_pi_minion_workflow.
export function formatWorkflowScheduleLines(
  cron: string,
  nextRun: Date | null,
  total: number,
  now: Date = new Date(),
  unenforced = 0,
  minionDefault = 0
): string[] {
  return [
    `Runs on "${cron}" — next run ${formatNextRun(nextRun, now)}`,
    `${formatBudgetCap(total, unenforced, minionDefault).replace(/^budget/, "Budget")} per run`,
    "Stops itself when the final step reports done, or with cancel_pi_minion_schedule."
  ];
}

function joinIds(ids: string[]): string {
  return ids.join(", ");
}

// Longer than a job title: the confirm dialog is the user's only look at what each step does.
const CONFIRM_STEP_TITLE_LENGTH = 80;

// The workflow session's opening message in /resume: each step with its
// model/effort, what it waits for, and its task.
export function formatWorkflowPlan(wf: Pick<MinionWorkflow, "title" | "context" | "steps">): string {
  return [
    `Workflow: ${wf.title}`,
    "",
    `Context: ${wf.context}`,
    "",
    ...wf.steps.flatMap((step) => {
      const label = formatStepModelLabel({ model: step.model, effort: step.effort, minion: step.minion });
      return [
        `## ${step.id}${label ? ` (${label})` : ""}${step.dependsOn.length ? ` after ${step.dependsOn.join(", ")}` : ""}`,
        "",
        step.task,
        ""
      ];
    })
  ].join("\n").trimEnd();
}

// "<workflow title> › <step id>": a step job's title in the picker, modal
// header, child session name and result frontmatter.
export function workflowStepTitle(workflowTitle: string, stepId: string): string {
  return `${workflowTitle} › ${stepId}`;
}

// Picker rows for a running workflow: its ⇉ row (⇉ is present in common
// monospace fonts; ⛓ and ⏱ are not), then each started step's job indented
// beneath it — running and finished alike, so mid-run a completed step can
// still be previewed.
export function workflowPickerRows(id: string, wf: MinionWorkflow): Array<{ id: string; label: string }> {
  return [
    { id, label: formatWorkflowLabel(wf) },
    ...wf.steps.flatMap((step) => {
      if (!step.jobId) return [];
      const mark = step.status === "done" ? "✓ " : step.status === "failed" ? "✗ " : "";
      const label = formatStepModelLabel({
        model: step.model,
        resolvedModel: jobMeta.get(step.jobId)?.resolvedModel,
        effort: step.effort,
        minion: step.minion
      });
      return [{ id: step.jobId, label: label ? `  › ${mark}${step.id} - ${label}` : `  › ${mark}${step.id}` }];
    })
  ];
}

// The workflow a step's job belongs to, so its preview can offer ←/→ across
// its siblings. Undefined for standalone jobs and schedules (no owning step).
export function workflowForJobId(
  workflows: ReadonlyMap<string, MinionWorkflow>,
  id: string
): MinionWorkflow | undefined {
  for (const wf of workflows.values()) {
    if (wf.steps.some((step) => step.jobId === id)) return wf;
  }
  return undefined;
}

// Structured confirm content for minion.ui.ts's confirmWorkflow overlay.
// Stages are display-only groups; each step line names exactly what it waits for.
export function formatWorkflowConfirm(
  def: WorkflowDef,
  config: Pick<MinionConfig, "maxBudgetUsd" | "timeoutMs">,
  // Extra lines for a scheduled workflow; also swaps the closing question.
  scheduleLines?: string[],
  enforces: (model: string) => boolean = modelEnforcesBudget
): WorkflowConfirm {
  const stages = workflowStages(def.steps);
  const byId = new Map(def.steps.map((step) => [step.id, step]));
  const total = workflowBudget(def, config, enforces);
  const minionDefault = minionDefaultBudgetSteps(def, enforces);
  const count = def.steps.length;
  const title = `${def.title} — ${count} pi minion${count === 1 ? "" : "s"} in ${stages.length} stage${stages.length === 1 ? "" : "s"}, ${formatBudgetCap(total, unenforcedStepIds(def, enforces).length, minionDefault)}`;
  const text = (value: string, muted = false): ConfirmLine[] =>
    value.split("\n").map((line) => [{ text: line, ...(muted ? { style: "muted" as const } : {}) }]);
  const lines: ConfirmLine[] = [[]];
  stages.forEach((ids, index) => {
    const heading =
      index === 0
        ? `Stage 1 (start right away${ids.length > 1 ? ", in parallel" : ""})`
        : `Stage ${index + 1}`;
    lines.push([{ text: heading, style: "muted" }]);
    for (const id of ids) {
      const step = byId.get(id)!;
      const line: ConfirmLine = [
        { text: `  • ${id}: ${deriveJobTitle(step.task, CONFIRM_STEP_TITLE_LENGTH)} — ` }
      ];
      if (step.model) {
        const display = formatModelEffort({ model: step.model, effort: step.effort });
        line.push({ text: display.modelText, style: "muted" });
        if (display.effortText) {
          line.push({ text: ` ${display.effortText}`, style: "effort", effort: step.effort });
        }
        if (step.minion) line.push({ text: `, minion ${step.minion}` });
      } else if (step.minion) {
        line.push({ text: `minion ${step.minion}` });
      }
      // A minion step without an explicitly named timeout reads the minion file
      // each tick, so the config default would be the wrong number here.
      line.push(
        isMinionStep(step) && step.timeoutMs === undefined && def.timeoutMs === undefined
          ? { text: " · ≤ minion default timeout", style: "muted" }
          : { text: ` · ≤${formatDurationMs(stepTimeout(step, def, config))}`, style: "muted" }
      );
      if (!enforces(step.model)) line.push({ text: " · no cost ceiling", style: "muted" });
      const deps = step.dependsOn ?? [];
      if (deps.length > 0) {
        let wait = ` · starts when ${joinIds(deps)} ${deps.length === 1 ? "finishes" : "finish"}`;
        const refs = referencedStepIds(step.task);
        if (refs.length > 0) wait += `; uses ${refs.length === 1 ? "its result" : "their results"}`;
        line.push({ text: wait, style: "muted" });
      }
      lines.push(line);
    }
  });
  lines.push(
    [],
    ...(scheduleLines
      ? [
          ...text(
            "Each minion works in the background in this workspace. A step that fails or reports its packet\nunworkable aborts the whole run (that summary starts a turn); otherwise the tick posts one quiet\nsummary — unless the run self-stops the schedule or no step succeeded; either starts a turn.",
            true
          ),
          [],
          ...scheduleLines.flatMap((line) => text(line)),
          [],
          ...text("Schedule this workflow?")
        ]
      : [
          ...text(
            "Each minion works in the background in this workspace. A step that fails or reports its packet\nunworkable aborts the whole run and posts a summary; otherwise one summary posts when all\nfinish. Cancel anytime with \"cancel the workflow\".",
            true
          ),
          [],
          ...text("Run this workflow?")
        ])
  );
  return { title, lines };
}

export function workflowStatus(wf: Pick<MinionWorkflow, "cancelled" | "steps">): WorkflowStatus {
  if (wf.cancelled) return "cancelled";
  if (wf.steps.some((step) => step.status === "pending" || step.status === "running")) {
    return "running";
  }
  return wf.steps.every((step) => step.status === "done") ? "done" : "failed";
}

// A step's first non-empty line, capped: under STEP_RESULT_INSTRUCTION that
// line is the TLDR the orchestrator needs, and the reportPath link carries
// the detail it must ask for.
const TLDR_LENGTH = 200;
function resultHead(step: WorkflowStep): string | undefined {
  return step.result
    ?.split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0)
    ?.slice(0, TLDR_LENGTH);
}

// One summary/alert bullet: status, model, usage, report link, then its TLDR
// (which is also the failure reason for a step that never produced a report).
function stepBullet(step: WorkflowStep): string {
  const head = resultHead(step);
  const stats = step.tokenUsage
    ? ` · ${formatTokenUsage(step.tokenUsage.input, step.tokenUsage.output, step.tokenUsage.cacheWrite, step.tokenUsage.cacheRead)} · ${formatCostUsd(step.totalCostUsd).replaceAll("$", "\\$")}`
    : "";
  const link = step.reportPath ? ` · [${step.reportPath}](${pathToFileURL(step.reportPath).href})` : "";
  const meta = step.jobId ? jobMeta.get(step.jobId) : undefined;
  const model = formatStepModelLabel({
    model: step.model,
    resolvedModel: meta?.resolvedModel,
    effort: step.effort,
    minion: step.minion
  });
  return `- ${step.id}: ${step.status}${model ? ` · ${model}` : ""}${stats}${link}${head ? `\n  ${head}` : ""}`;
}

// The workflow's single end-of-run post: one line per step with its status,
// model, usage, cost and reportPath link rather than inlined results.
export function formatWorkflowSummary(wf: MinionWorkflow, note?: string, alert?: string): string {
  const status = workflowStatus(wf);
  const counts = (["done", "failed", "skipped", "cancelled"] as const)
    .map((name) => [name, wf.steps.filter((step) => step.status === name).length] as const)
    .filter(([, n]) => n > 0)
    .map(([name, n]) => `${n} ${name}`)
    .join(", ");
  const lines = wf.steps.map(stepBullet);
  return [
    `## Pi minion workflow ${status}: ${wf.title}`,
    "",
    counts,
    "",
    ...lines,
    ...(wf.steps.some((step) => step.reportPath)
      ? ["", "Open the reportPath of the step whose TLDR above isn't enough — that one file, not every report."]
      : []),
    ...(note ? ["", `**Schedule stopped:** ${note}`] : []),
    ...(alert ? ["", `**Needs attention:** ${alert}`] : [])
  ].join("\n");
}

// Same as schedule-store.ts's rehomeSchedules, for workflows: later steps
// run under the replacement session and thread their child sessions under
// its file.
export function rehomeWorkflows(from: string, to: string, sessionFile: string | undefined): void {
  for (const wf of workflows.values()) {
    if (wf.sessionId !== from) continue;
    wf.sessionId = to;
    wf.sessionFile = sessionFile;
  }
}

// Same rationale as schedule-store.ts's scheduleIdsOwnedBySession.
export function workflowIdsOwnedBySession(
  workflows: ReadonlyMap<string, { sessionId: string }>,
  sessionId: string
): string[] {
  return [...workflows.entries()]
    .filter(([, wf]) => wf.sessionId === sessionId)
    .map(([id]) => id);
}

export function resolveOwnedWorkflow(
  workflows: ReadonlyMap<string, { sessionId: string }>,
  id: string,
  sessionId: string
): boolean {
  return workflows.get(id)?.sessionId === sessionId;
}

// The alt+j picker row.
export function formatWorkflowLabel(wf: Pick<MinionWorkflow, "title" | "steps">): string {
  const done = wf.steps.filter((step) => step.status === "done").length;
  const running = wf.steps.filter((step) => step.status === "running").map((step) => step.id);
  return `${glyph("⇉ ")}${wf.title} · ${done}/${wf.steps.length} steps${running.length ? ` · ${joinIds(running)}` : ""}`;
}

// A step's model shows as the CLI-reported id once its job has one (running
// or finished), and as the requested alias until then.
export function workflowWidgetStatus(
  wf: MinionWorkflow,
  resolvedModel: (jobId: string) => string | undefined = (jobId) => jobMeta.get(jobId)?.resolvedModel
): WorkflowWidgetStatus {
  const stages = workflowStages(wf.steps);
  const open = new Set(
    wf.steps
      .filter((step) => step.status === "pending" || step.status === "running")
      .map((step) => step.id)
  );
  const current = stages.findIndex((ids) => ids.some((id) => open.has(id)));
  return {
    title: wf.title,
    startedAt: wf.startedAt,
    stage: (current === -1 ? stages.length - 1 : current) + 1,
    stages: stages.length,
    steps: wf.steps.map((step) => ({
      id: step.id,
      status: step.status,
      model: step.model,
      resolvedModel: step.jobId ? resolvedModel(step.jobId) : undefined,
      effort: step.effort,
      minion: step.minion,
      jobId: step.jobId,
      startedAt: step.startedAt,
      finishedAt: step.finishedAt,
      tokenUsage: step.tokenUsage,
      turns: step.turns
    }))
  };
}
