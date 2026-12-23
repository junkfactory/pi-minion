import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import { DEFAULT_PRUNE_AFTER_DAYS, loadConfig, readShortcutConfigSync, resolveShortcut } from "./config.js";
import { setShowGlyphs } from "./glyphs.js";
import { ensureRegistry, listAdapters } from "./adapters/registry.js";
import {
  bindSessionApi,
  getJobUI,
  holdPostsFor,
  jobIdsOwnedBySession,
  jobs,
  noteTurnStarted,
  peekJobUI,
  postToSession,
  pruneOldJobs,
  rehomeJobs,
  releaseSessionApi,
  settleAwaitingPosts,
  stopJob
} from "./job-store.js";
import { startJob, validateRequest } from "./job-runner.js";
import { listMinions, resolveMinion, type MinionDefinition, type MinionSummary } from "./minions.js";
import {
  combineInheritedContext,
  entriesFromAgentMessages,
  serializeInheritedContext
} from "./session-context.js";
import type { MinionConfig, MinionRequest } from "./adapters/types.js";
import type { JobUI } from "./minion.ui.js";
import { DISPLAY_ENTRY_TYPE, type PiMinionDisplayEntry } from "./job-types.js";
import { logJobEvent } from "./log.js";
import { openPiMinionsPicker } from "./modal.js";
import {
  rehomeSchedules,
  scheduleIdsOwnedBySession,
  schedules,
  stopSchedule
} from "./schedule-store.js";
import { registerTools } from "./tools.js";
import { cancelWorkflow, defaultWorkflowDeps } from "./workflow-runner.js";
import { rehomeWorkflows, workflowIdsOwnedBySession, workflows } from "./workflow-store.js";

const MAX_COLLAPSED_ENTRY_LINES = 12;

// The shared JobUI is only torn down once nothing still draws on it: no job,
// and no workflow between steps (it has no job then, but starts the next one).
export function canDisposeJobUI(jobCount: number, allWorkflows: Iterable<{ finishedAt?: number }>): boolean {
  return jobCount === 0 && [...allWorkflows].every((wf) => wf.finishedAt !== undefined);
}

// Module-level, not per factory run: set by the replaced session's
// session_shutdown and consumed by its replacement's session_start, which
// run in different factory instances.
let replacedSessionId: string | undefined;

// Captured by the startup chain below so session_start's startSession
// dispatch can await adapter detection even if that async chain hasn't
// landed yet. Undefined only while loadConfig() is pending or failed —
// without a config there is nothing to detect against.
let bootstrappedConfig: Awaited<ReturnType<typeof loadConfig>> | undefined;

// Registration must not depend on the startup chain's loadConfig() having
// resolved first: on /reload, session_start can fire before it does, and
// skipping registration (and the startSession seeding that follows it) even
// once leaves pi's model registry unseeded for the whole session — empty
// help list, every model "Unknown model". Fall back to loading the config
// here; only a genuinely failed load skips registration. Exported for the
// regression test that pins this ordering guarantee.
export async function ensureRegistryReady(): Promise<void> {
  const config = bootstrappedConfig ?? (await loadConfig().catch(() => undefined));
  if (!config) return;
  bootstrappedConfig = config;
  await ensureRegistry(config);
}

export type PiMinionsCommandDeps = {
  listMinions: () => Promise<MinionSummary[]>;
  resolveMinion: (name: string) => Promise<MinionDefinition>;
  validateRequest: (request: MinionRequest, cwd: string, config: MinionConfig) => Promise<MinionRequest>;
  loadConfig: () => Promise<MinionConfig>;
  startJob: (
    request: MinionRequest,
    cwd: string,
    sessionId: string,
    parentSessionFile: string | undefined,
    notify: (message: string) => void,
    jobUI: JobUI
  ) => Promise<string>;
};

const piMinionsCommandDeps: PiMinionsCommandDeps = {
  listMinions,
  resolveMinion,
  validateRequest,
  loadConfig,
  startJob
};

// Test seam: injected deps let tests exercise the command without spawning a
// real job or touching the user's minion directory/config.
// A minion whose file pins both model and effort runs directly; leaving
// either unset makes it an agent-lane minion: the primary agent classifies
// the task per run (routing table) and delegates it via run_pi_minion.
function agentLaneOnly(m: { model: string | null; effort: string | null }): boolean {
  return m.model === null || m.effort === null;
}

export async function getPiMinionsArgumentCompletions(
  prefix: string,
  deps: Pick<PiMinionsCommandDeps, "listMinions"> = piMinionsCommandDeps
): Promise<Array<{ value: string; label: string }> | null> {
  if (/\s/.test(prefix.trim())) return null;
  // Direct runs are the explicit lane: a minion the file leaves without
  // model/effort is an agent-lane minion (the primary agent classifies it per
  // run and delegates via run_pi_minion), so it is shown but tagged instead of
  // silently omitted — an invisible missing entry would look like a bug.
  const names = (await deps.listMinions()).filter((m) => m.name.startsWith(prefix.trim()));
  return names.length
    ? names.map((m) => ({
        value: m.name,
        label: agentLaneOnly(m) ? `${m.name} (agent-lane only)` : m.name
      }))
    : null;
}

export async function handlePiMinionsCommand(
  args: string,
  ctx: ExtensionContext,
  deps: PiMinionsCommandDeps = piMinionsCommandDeps
): Promise<void> {
  const trimmed = args.trim();
  if (!trimmed) {
    await openPiMinionsPicker(ctx);
    return;
  }
  const whitespace = trimmed.search(/\s/);
  const name = whitespace === -1 ? trimmed : trimmed.slice(0, whitespace);
  const task = whitespace === -1 ? "" : trimmed.slice(whitespace).trim();
  if (!task) {
    const names = (await deps.listMinions()).map((m) =>
      agentLaneOnly(m) ? `${m.name} (agent-lane only)` : m.name
    );
    ctx.ui.notify(
      `Usage: /pi-minions <name> <task…> (no arguments opens the job browser). Valid names: ${names.length ? names.join(", ") : "none"}.`,
      "info"
    );
    return;
  }
  let minion: MinionDefinition;
  try {
    minion = await deps.resolveMinion(name);
  } catch (error) {
    ctx.ui.notify((error as Error).message, "info");
    return;
  }
  // User-facing check for manually-typed non-self-sufficient minions: the
  // agent-facing routingTable error read to a human is an instruction nobody
  // in this path can act on.
  const missing: string[] = [];
  if (minion.model === undefined) missing.push("model");
  if (minion.effort === undefined) missing.push("effort");
  if (missing.length > 0) {
    ctx.ui.notify(
      `Minion "${name}" defines no ${missing.join(" and ")} — direct runs need a minion that pins both. Minions left without model/effort are for the primary agent to classify per run and delegate via run_pi_minion; add them to the minion file to run it here.`,
      "info"
    );
    return;
  }
  try {
    let context: string | undefined;
    if (minion.inheritContext !== undefined) {
      const inherited = serializeInheritedContext(
        minion.inheritContext,
        entriesFromAgentMessages(ctx.sessionManager.buildSessionProjection().messages)
      );
      context = combineInheritedContext(inherited);
    }
    const validated = await deps.validateRequest(
      {
        task,
        minion: name,
        model: "",
        effort: "",
        workspace: ctx.cwd,
        context,
        ...(context !== undefined ? { contextInherited: true as const } : {})
      },
      ctx.cwd,
      await deps.loadConfig()
    );
    const id = await deps.startJob(
      validated,
      ctx.cwd,
      ctx.sessionManager.getSessionId(),
      ctx.sessionManager.getSessionFile(),
      (message) => ctx.ui.notify(message, "info"),
      getJobUI(ctx)
    );
    ctx.ui.notify(
      `Pi minion job ${id} running in the background — its result posts to this transcript when it finishes.`,
      "info"
    );
  } catch (error) {
    ctx.ui.notify((error as Error).message, "error");
  }
}

export default function (pi: ExtensionAPI) {
  // Must happen synchronously here, not inside the async loadConfig() chain
  // below — see readShortcutConfigSync()'s comment for why an async
  // registration silently never takes effect.
  const startupConfig = readShortcutConfigSync();
  setShowGlyphs(startupConfig.showGlyphs);
  pi.registerShortcut(resolveShortcut(startupConfig), {
    description: "Browse running pi-minion jobs and open a live detail view.",
    handler: openPiMinionsPicker
  });

  loadConfig()
    .then((config) => {
      // Non-blocking CLI detection: registration = presence of the adapter's
      // command on PATH, instances bound to this config. session_start's
      // startSession dispatch awaits ensureRegistry() first, so it only ever
      // reaches registered adapters.
      bootstrappedConfig = config;
      void ensureRegistry(config);
      return pruneOldJobs(config.pruneAfterDays ?? DEFAULT_PRUNE_AFTER_DAYS);
    })
    .catch(() => {
      // Best-effort startup cleanup; ignore missing/invalid config.
    });

  pi.registerEntryRenderer(DISPLAY_ENTRY_TYPE, (entry, { expanded }, theme) => {
    const { content, indent } = entry.data as PiMinionDisplayEntry;
    const paddingX = indent ? 2 : 0;
    const mdTheme = getMarkdownTheme();
    const lines = content.split("\n");
    const truncated = lines.length > MAX_COLLAPSED_ENTRY_LINES;
    if (expanded || !truncated) {
      return new Markdown(content, paddingX, 0, mdTheme);
    }
    const collapsed = lines.slice(0, MAX_COLLAPSED_ENTRY_LINES).join("\n");
    const container = new Container();
    container.addChild(new Markdown(collapsed, paddingX, 0, mdTheme));
    container.addChild(
      new Text(theme.fg("muted", "(Ctrl+O to expand)"), paddingX, 0)
    );
    return container;
  });

  registerTools(pi);

  pi.registerCommand("pi-minions", {
    description:
      "With no arguments: browse running pi-minion jobs. With arguments: /pi-minions <name> <task…> — run a named minion (help_pi_minion lists them) directly on a task.",
    getArgumentCompletions: (prefix) => getPiMinionsArgumentCompletions(prefix),
    handler: (args, ctx) => handlePiMinionsCommand(args, ctx)
  });

  pi.on("session_shutdown", async (event, ctx) => {
    // `reason` is "quit" | "reload" | "new" | "resume" | "fork" — only "quit"
    // means the disposing session is really done, not swapped for a sibling
    // under /reload, /new, fork, or resume (killing in-flight jobs on those
    // was the bug reported as a ~15min-timeout job dying in ~11s with no
    // explanation). But "quit" fires per session, not per process: this
    // extension factory runs once for the whole pi process and its `jobs`
    // map is shared by every session — including subagents, which get their
    // own short-lived session and their own "quit" once their turn ends. So
    // a sibling subagent finishing normally must not reap a job started by a
    // different (still-running) session; scope the kill to jobs whose
    // sessionId matches the one actually quitting.
    const sessionId = ctx.sessionManager.getSessionId();
    releaseSessionApi(sessionId, pi);
    noteTurnStarted(sessionId);
    if (event.reason !== "quit") {
      replacedSessionId = sessionId;
      holdPostsFor(sessionId);
      return;
    }
    // Workflows first (pending steps cancelled, then running ones stopped),
    // so none can start another step; then schedules, so none can tick and
    // start a job after its jobs are reaped.
    for (const id of workflowIdsOwnedBySession(workflows, sessionId)) {
      cancelWorkflow(id, defaultWorkflowDeps);
      workflows.delete(id);
    }
    for (const id of scheduleIdsOwnedBySession(schedules, sessionId)) stopSchedule(id);
    for (const id of jobIdsOwnedBySession(jobs, sessionId)) stopJob(id);
    if (canDisposeJobUI(jobs.size, workflows.values())) peekJobUI()?.dispose();
  });

  pi.on("session_start", async (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    // Only a replacement consumes the handoff — a subagent's own session
    // starts with "startup" and must not take over the replaced session's jobs.
    if (event.reason !== "startup" && replacedSessionId !== undefined) {
      rehomeJobs(replacedSessionId, sessionId);
      rehomeSchedules(replacedSessionId, sessionId, ctx.sessionManager.getSessionFile());
      rehomeWorkflows(replacedSessionId, sessionId, ctx.sessionManager.getSessionFile());
      replacedSessionId = undefined;
    }
    bindSessionApi(sessionId, pi);
    // Only registered adapters receive startSession/refreshCatalog — wait for
    // detection first (a no-op once the startup chain already ran, or while
    // tests have pinned the registry). Skipped only when loadConfig() failed;
    // without a config there is nothing to detect against. Loads the config
    // itself when the startup chain hasn't resolved yet (see
    // ensureRegistryReady) so this event's timing can't skip seeding.
    await ensureRegistryReady();
    // Generic session-start hook over every registered adapter — the parent
    // process's live state (pi: its model registry; agy: kicks off a model
    // catalog refresh) gets captured here, so ownsModel routes against real
    // availability from now on instead of a cold/hardcoded cache.
    for (const adapter of listAdapters()) {
      adapter.startSession?.(ctx);
      void adapter.refreshCatalog?.();
    }
    // Fires on the new, non-stale runner immediately after every session
    // replacement (/reload, /new, fork, switchSession) — and at process
    // startup — with a ctx that's valid even though no tool/command has
    // been invoked yet. A job started before the replacement keeps running
    // and keeps ticking its own statusInterval (see job-runner.ts's startJob()), but any
    // widget update it made while jobUI's ctx was stale was silently
    // swallowed; this hands jobUI a fresh ctx as early as possible so the
    // widget self-heals as soon as the reload finishes, not on whatever
    // unrelated tool/command call happens to come next. No-op if no job has
    // ever run in this process (jobUI is only created lazily).
    peekJobUI()?.setCtx(ctx);
  });

  pi.on("turn_start", (_event, ctx) => {
    noteTurnStarted(ctx.sessionManager.getSessionId());
  });

  pi.on("agent_settled", async (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    const reposts = settleAwaitingPosts(sessionId, ctx.isIdle());
    for (const post of reposts ?? []) {
      void logJobEvent("post_retry", {
        id: sessionId,
        model: "-",
        detail: `bytes=${Buffer.byteLength(post.content)}`
      });
      postToSession(
        sessionId,
        post.content,
        { ...post.details, watchdogRetry: true },
        true,
        post.displayContent,
        { track: false }
      );
    }
  });
}
