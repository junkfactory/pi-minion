import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createJobUI, type JobUI } from "./minion.ui.js";
import { resolveAdapterForModel } from "./adapters/registry.js";
import { logJobEvent } from "./log.js";
import { JOB_ROOT } from "./paths.js";
import {
  DISPLAY_ENTRY_TYPE,
  RESULT_MESSAGE_TYPE,
  type JobMetaEntry,
  type JobMetaStatus,
  type PiMinionDisplayEntry,
  type MinionJob
} from "./job-types.js";

export { JOB_ROOT };

export const jobs = new Map<string, MinionJob>();
export const jobMeta = new Map<string, JobMetaEntry>();
let jobUI: JobUI | undefined;

// Each session start (including every /reload, /new, fork, and resume) runs
// the extension factory with a fresh `pi`, and the previous one throws once
// its session is replaced. A job outlives that, so its result must post
// through its owning session's current handle, looked up at post time —
// never the `pi` captured when the job started.
const sessionApis = new Map<string, ExtensionAPI>();

// A replaced session's id points at its replacement (/new, fork, resume), so
// anything still holding the old id — a job that was mid-start when
// rehomeJobs ran — resolves to the session the user is now in.
const sessionAliases = new Map<string, string>();

// Posts for a session whose handle is released but whose replacement hasn't
// bound yet (between a non-quit session_shutdown and the next session_start).
// Only sessions in `replacing` hold posts, so one that really ended still
// drops them instead of queueing forever. Flushed on bind.
type PendingPost = { content: string; displayContent: string; details: Record<string, unknown>; triggerTurn: boolean; track?: boolean };
const pendingPosts = new Map<string, PendingPost[]>();
const replacing = new Set<string>();
const MAX_PENDING_POSTS = 50;
const cappedLogged = new Set<string>();

// Keeps the newest MAX_PENDING_POSTS per session; the cap is logged once per id.
function enqueuePending(id: string, post: PendingPost): void {
  const queue = [...(pendingPosts.get(id) ?? []), post];
  if (queue.length > MAX_PENDING_POSTS) {
    queue.splice(0, queue.length - MAX_PENDING_POSTS);
    if (!cappedLogged.has(id)) {
      cappedLogged.add(id);
      void postLog("post_flush_failed", {
        id,
        model: "-",
        detail: `reason=pending-cap dropped_oldest cap=${MAX_PENDING_POSTS}`
      });
    }
  }
  pendingPosts.set(id, queue);
}

let postLog: typeof logJobEvent = logJobEvent;
export function setPostLogSinkForTest(sink?: typeof logJobEvent): void {
  postLog = sink ?? logJobEvent;
}

export function resolveSessionId(sessionId: string): string {
  let id = sessionId;
  for (let hops = 0; sessionAliases.has(id) && hops < sessionAliases.size; hops++) id = sessionAliases.get(id)!;
  return id;
}

export function bindSessionApi(sessionId: string, pi: ExtensionAPI): void {
  sessionApis.set(sessionId, pi);
  replacing.delete(sessionId);
  const pending = pendingPosts.get(sessionId);
  pendingPosts.delete(sessionId);
  const failed: PendingPost[] = [];
  for (const post of pending ?? []) if (!deliver(sessionId, post)) failed.push(post);
  if (failed.length > 0) {
    void postLog("post_flush_failed", {
      id: sessionId,
      model: "-",
      detail: `reason=flush-requeue count=${failed.length}`
    });
    for (const post of failed) enqueuePending(sessionId, post);
  }
}

// Called on a non-quit session_shutdown: its replacement binds shortly.
export function holdPostsFor(sessionId: string): void {
  replacing.add(sessionId);
}

export function releaseSessionApi(sessionId: string, pi: ExtensionAPI): void {
  if (sessionApis.get(sessionId) === pi) sessionApis.delete(sessionId);
}

export function sessionApi(sessionId: string): ExtensionAPI | undefined {
  return sessionApis.get(sessionId);
}

// Moves jobs from a replaced session to its replacement (/new, fork, resume),
// so their results, list_pi_minions, and cancel_pi_minion follow the user.
export function rehomeJobs(from: string, to: string): void {
  for (const job of jobs.values()) if (job.sessionId === from) job.sessionId = to;
  for (const meta of jobMeta.values()) if (meta.sessionId === from) meta.sessionId = to;
  if (from === to) return;
  sessionAliases.set(from, to);
  if (replacing.delete(from)) replacing.add(to);
  const pending = pendingPosts.get(from);
  if (pending) {
    pendingPosts.delete(from);
    // Capped enqueue, not a raw concat: a replacement must not push the
    // destination past MAX_PENDING_POSTS silently.
    for (const post of pending) enqueuePending(to, post);
  }
}

// Posts into the owning session through its current handle, looked up now —
// never one captured earlier (see sessionApis above). No handle means the
// session is mid-replacement, so the post waits for its replacement to bind
// (see pendingPosts); if it quits instead, the content is still in result.md
// and the child session.
// Returns true when the post reached the session (entry + message delivered
// without a throw) or was queued for a replacing session; false when dropped.
function deliver(id: string, post: PendingPost): boolean {
  const pi = sessionApi(id);
  if (!pi) {
    if (replacing.has(id)) {
      enqueuePending(id, post);
      return true;
    }
    void postLog("post_dropped", {
      id,
      model: "-",
      detail: `reason=no-session-handle bytes=${Buffer.byteLength(post.content)}`
    });
    return false;
  }
  try {
    pi.appendEntry(DISPLAY_ENTRY_TYPE, { content: post.displayContent, indent: true } satisfies PiMinionDisplayEntry);
    pi.sendMessage(
      { customType: RESULT_MESSAGE_TYPE, content: post.content, display: false, details: post.details },
      { triggerTurn: post.triggerTurn, deliverAs: "followUp" }
    );
    // Armed here, not at postToSession, so a post queued for a replacing
    // session arms only when this flush actually delivers it, under the id
    // it was delivered under (rehomeJobs does not move awaitingTurn).
    if (post.triggerTurn && post.track !== false) notePost(id, post);
    return true;
  } catch (error) {
    // A handle can still go stale between a session's shutdown and its
    // replacement's start; a throw here would be an uncaught exception
    // that takes down the whole pi process.
    const reason = error instanceof Error ? error.message : String(error);
    void postLog("post_failed", {
      id,
      model: "-",
      detail: `error="${reason.replaceAll('"', "'")}"`
    });
    return false;
  }
}

// Posts handed to a session with triggerTurn=true, awaiting proof that a
// turn started. Cleared by turn_start; re-issued once on agent_settled when
// the session settles idle with no turn since the post (a queued follow-up
// that no run will drain, or a sendMessage that swallowed a throw).
type WatchdogPost = PendingPost & { retried: boolean };
const awaitingTurn = new Map<string, WatchdogPost[]>();

function notePost(sessionId: string, post: PendingPost): void {
  const id = resolveSessionId(sessionId);
  awaitingTurn.set(id, [...(awaitingTurn.get(id) ?? []), { ...post, retried: false }]);
}

export function noteTurnStarted(sessionId: string): void {
  awaitingTurn.delete(resolveSessionId(sessionId));
}

// Returns the posts to re-issue (never-retried ones) when the session is
// idle; undefined when it is still active — keep waiting.
export function settleAwaitingPosts(sessionId: string, isIdle: boolean): WatchdogPost[] | undefined {
  const id = resolveSessionId(sessionId);
  if (!isIdle) return undefined;
  const posts = awaitingTurn.get(id);
  awaitingTurn.delete(id);
  return posts?.filter((post) => !post.retried);
}

export function postToSession(
  sessionId: string,
  content: string,
  details: Record<string, unknown>,
  triggerTurn: boolean,
  displayContent: string = content,
  opts: { track?: boolean } = {}
): boolean {
  const post: PendingPost = { content, displayContent, details, triggerTurn, track: opts.track };
  return deliver(resolveSessionId(sessionId), post);
}

export function getJobUI(ctx: ExtensionContext): JobUI {
  if (jobUI) {
    // Every caller here already holds a fresh, valid ctx for this call —
    // hand it over each time, not just on the first call, since jobUI is a
    // process-lifetime singleton and the ctx it captured earlier goes stale
    // the moment its session is replaced (reload/new/fork/switchSession).
    jobUI.setCtx(ctx);
  } else {
    jobUI = createJobUI(ctx);
  }
  return jobUI;
}

// The singleton as-is, without creating it — for lifecycle hooks that must
// stay a no-op when no job has ever run in this process.
export function peekJobUI(): JobUI | undefined {
  return jobUI;
}

export function clearJobViews(ui: JobUI, id: string): void {
  ui.clearJob(id);
  ui.finishModalJob(id);
}

// Kills a job's process and forgets it. Callers decide whether it's theirs
// to stop (see resolveOwnedJob / jobIdsOwnedBySession).
export function stopJob(id: string): void {
  const job = jobs.get(id);
  if (!job) return;
  clearTimeout(job.timeout);
  job.stop();
  jobs.delete(id);
}

// Mid-run steering: session-gated exactly like cancel, but the frame belongs
// to the adapter. The adapter-boundary test forbids importing a CLI module
// here, so the job's own model is resolved through the registry — the same
// adapter instance class that built the initial stdin prompt. Rejects rather
// than returning a sentinel: every failure means no frame was delivered, and
// callers surface the message verbatim instead of pretending delivery.
export async function steerJob(
  id: string,
  sessionId: string,
  message: string,
  deliverAs: "steer" | "followUp" = "steer"
): Promise<void> {
  if (!resolveOwnedJob(jobs, id, sessionId)) {
    throw new Error(`No running pi minion job ${id} owned by this session was found.`);
  }
  const job = jobs.get(id)!;
  // Settling flips the job to "finalizing" before closing the channel; the
  // extra stream check covers a channel that ended between the two.
  if (!job.stdin || job.stdin.writableEnded || job.stdin.destroyed) {
    throw new Error(`Pi minion job ${id} has no open steering channel.`);
  }
  const adapter = resolveAdapterForModel(jobMeta.get(id)?.model ?? "");
  const frame = adapter.steerFrame?.(message, deliverAs);
  if (frame === undefined) {
    throw new Error(`Steering is not supported for ${adapter.command}.`);
  }
  // Delivery is only real once the write callback confirms it: a wire failure
  // (the child closed its end after the checks above) must reject rather than
  // let the tool report the message as delivered.
  const channel = job.stdin;
  await new Promise<void>((resolve, reject) => {
    channel.write(frame, (error) =>
      error
        ? reject(new Error(`Pi minion job ${id} has no open steering channel.`))
        : resolve()
    );
  });
}

export function markJobFinished(
  id: string,
  status: Exclude<JobMetaStatus, "running">,
  extra: Pick<JobMetaEntry, "reportPath" | "turnsSeen" | "maxTurns"> = {},
): JobMetaEntry | undefined {
  const meta = jobMeta.get(id);
  if (meta) Object.assign(meta, { status, finishedAt: Date.now(), ...extra });
  return meta;
}

// jobMeta backs list_pi_minions' finished-job hints, not just the
// /pi-minions UI, so it needs the same retention as pruneOldJobs' on-disk
// cleanup rather than growing unbounded for the life of the process.
export function pruneJobMeta(days: number): void {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  for (const [id, meta] of jobMeta) {
    if (meta.status !== "running" && (meta.finishedAt ?? 0) < cutoff) {
      jobMeta.delete(id);
    }
  }
}

export async function pruneOldJobs(days: number): Promise<void> {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  let entries;
  try {
    entries = await readdir(JOB_ROOT, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const jobDir = join(JOB_ROOT, entry.name);
        try {
          const info = await stat(jobDir);
          if (info.mtimeMs < cutoff) await rm(jobDir, { recursive: true });
        } catch {
          // Best-effort cleanup; ignore individual failures.
        }
      })
  );
}

// Extension factories load once per process and are shared across every
// session (including subagents), so a "quit" fired by one session must not
// reap a job started by a different, still-running one. Pulled out as a pure
// function so the selection logic is testable without a real ChildProcess/
// timer/ExtensionAPI.
export function jobIdsOwnedBySession(
  jobs: ReadonlyMap<string, { sessionId: string; status: string }>,
  sessionId: string
): string[] {
  return [...jobs.entries()]
    .filter(([, job]) => job.sessionId === sessionId && job.status === "running")
    .map(([id]) => id);
}

// Same testability rationale as jobIdsOwnedBySession. Unlike that helper,
// this one intentionally includes finished jobs (done/errored/cancelled), not
// just running ones — list_pi_minions uses it to hint an orchestrator at a
// just-finished job's reportPath before it writes context for a follow-up.
export function relevantJobsForSession(
  jobMeta: ReadonlyMap<string, JobMetaEntry>,
  sessionId: string,
  workspace: string
): Array<{ id: string } & JobMetaEntry> {
  return [...jobMeta.entries()]
    .filter(([, meta]) => meta.sessionId === sessionId && meta.workspace === workspace)
    .map(([id, meta]) => ({ id, ...meta }));
}

// Same testability rationale as jobIdsOwnedBySession: cancel_pi_minion must
// confirm the calling session owns the job before touching it. A job that
// has already exited and is finalizing its result is not "owned and
// running" — it's not cancellable, and its result is already on the way.
export function resolveOwnedJob(
  jobs: ReadonlyMap<string, { sessionId: string; status: string }>,
  id: string,
  sessionId: string
): boolean {
  const job = jobs.get(id);
  return job !== undefined && job.sessionId === sessionId && job.status === "running";
}
