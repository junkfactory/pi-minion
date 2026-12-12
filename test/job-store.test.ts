import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Writable } from "node:stream";
import {
  bindSessionApi,
  holdPostsFor,
  jobIdsOwnedBySession,
  jobMeta,
  jobs,
  noteTurnStarted,
  postToSession,
  rehomeJobs,
  releaseSessionApi,
  relevantJobsForSession,
  resolveOwnedJob,
  resolveSessionId,
  sessionApi,
  setPostLogSinkForTest,
  settleAwaitingPosts,
  steerJob
} from "../src/job-store.js";
import { createClaudeAdapter } from "../src/adapters/claude.js";
import { setAdaptersForTest } from "../src/adapters/registry.js";
import { createFakeAdapter, fakeConfig } from "./fakes.js";
import type { JobMetaEntry } from "../src/job-types.js";

// Captures delivery outcomes instead of writing the real pi-minion.log.
const logged: Array<{ status: string; detail: string }> = [];
setPostLogSinkForTest(async (status, info) => {
  logged.push({ status, detail: info.detail ?? "" });
});

describe("jobIdsOwnedBySession", () => {
  it("selects only jobs started by the given session", () => {
    const jobs = new Map([
      ["job-a", { sessionId: "session-1", status: "running" }],
      ["job-b", { sessionId: "session-2", status: "running" }],
      ["job-c", { sessionId: "session-1", status: "running" }]
    ]);
    assert.deepEqual(jobIdsOwnedBySession(jobs, "session-1"), ["job-a", "job-c"]);
  });

  it("returns nothing when no job belongs to the disposing session", () => {
    // Regression: a subagent's own short-lived session firing "quit" once its
    // turn ends must not reap a job started by a different, still-running
    // session — extensions load once per process and the jobs map is shared
    // across every session.
    const jobs = new Map([["job-a", { sessionId: "owner-session", status: "running" }]]);
    assert.deepEqual(jobIdsOwnedBySession(jobs, "unrelated-subagent-session"), []);
  });

  it("returns an empty array for an empty jobs map", () => {
    assert.deepEqual(jobIdsOwnedBySession(new Map(), "session-1"), []);
  });

  it("excludes a job that has exited and is finalizing its result", () => {
    // Regression: a job whose process already closed but hasn't posted its
    // result yet must not be swept as if it were still running.
    const jobs = new Map([["job-a", { sessionId: "session-1", status: "finalizing" }]]);
    assert.deepEqual(jobIdsOwnedBySession(jobs, "session-1"), []);
  });
});

function fakeJobMetaEntry(overrides: Partial<JobMetaEntry> = {}): JobMetaEntry {
  return {
    title: "pi minion task",
    model: "sonnet",
    prompt: "task text",
    workspace: "/tmp/workspace",
    sessionId: "session-1",
    status: "running",
    ...overrides
  };
}

describe("relevantJobsForSession", () => {
  it("includes both running and recently finished jobs owned by the session in the workspace", () => {
    const jobMeta = new Map([
      ["job-running", fakeJobMetaEntry({ status: "running" })],
      [
        "job-done",
        fakeJobMetaEntry({
          status: "done",
          finishedAt: Date.now(),
          reportPath: "/tmp/workspace-job/result.md"
        })
      ]
    ]);
    const result = relevantJobsForSession(jobMeta, "session-1", "/tmp/workspace");
    assert.deepEqual(
      result.map((job) => job.id),
      ["job-running", "job-done"]
    );
    assert.equal(result[1].reportPath, "/tmp/workspace-job/result.md");
  });

  it("excludes jobs owned by a different session", () => {
    const jobMeta = new Map([["job-a", fakeJobMetaEntry({ sessionId: "other-session" })]]);
    assert.deepEqual(relevantJobsForSession(jobMeta, "session-1", "/tmp/workspace"), []);
  });

  it("excludes jobs started in a different workspace", () => {
    const jobMeta = new Map([["job-a", fakeJobMetaEntry({ workspace: "/tmp/other-workspace" })]]);
    assert.deepEqual(relevantJobsForSession(jobMeta, "session-1", "/tmp/workspace"), []);
  });

  it("returns an empty array for an empty jobMeta map", () => {
    assert.deepEqual(relevantJobsForSession(new Map(), "session-1", "/tmp/workspace"), []);
  });
});

describe("resolveOwnedJob", () => {
  it("returns true when the job exists, is owned by the given session, and is running", () => {
    const jobs = new Map([["job-a", { sessionId: "session-1", status: "running" }]]);
    assert.equal(resolveOwnedJob(jobs, "job-a", "session-1"), true);
  });

  it("returns false when the job exists but is owned by a different session", () => {
    const jobs = new Map([["job-a", { sessionId: "session-1", status: "running" }]]);
    assert.equal(resolveOwnedJob(jobs, "job-a", "session-2"), false);
  });

  it("returns false when the job id doesn't exist in the map", () => {
    const jobs = new Map([["job-a", { sessionId: "session-1", status: "running" }]]);
    assert.equal(resolveOwnedJob(jobs, "job-missing", "session-1"), false);
  });

  it("returns false for an empty jobs map", () => {
    assert.equal(resolveOwnedJob(new Map(), "job-a", "session-1"), false);
  });

  it("returns false when the job has exited and is finalizing its result", () => {
    // Regression: a job in the gap between process exit and result posting
    // is no longer cancellable — it's not "not found", it's just done.
    const jobs = new Map([["job-a", { sessionId: "session-1", status: "finalizing" }]]);
    assert.equal(resolveOwnedJob(jobs, "job-a", "session-1"), false);
  });
});

describe("session api registry", () => {
  it("returns the bound handle and releases only the same one", () => {
    const oldPi = {} as any;
    const newPi = {} as any;
    bindSessionApi("s-reg", oldPi);
    bindSessionApi("s-reg", newPi); // /reload keeps the id, rebinds a fresh pi
    releaseSessionApi("s-reg", oldPi); // late shutdown from the old instance
    assert.equal(sessionApi("s-reg"), newPi);
    releaseSessionApi("s-reg", newPi);
    assert.equal(sessionApi("s-reg"), undefined);
  });
});

describe("rehomeJobs", () => {
  it("moves only the replaced session's jobs and metadata", () => {
    jobs.set("j-a", { sessionId: "old" } as any);
    jobs.set("j-b", { sessionId: "other" } as any);
    jobMeta.set("j-a", { sessionId: "old" } as any);
    rehomeJobs("old", "new");
    assert.equal(jobs.get("j-a")!.sessionId, "new");
    assert.equal(jobs.get("j-b")!.sessionId, "other");
    assert.equal(jobMeta.get("j-a")!.sessionId, "new");
    jobs.delete("j-a");
    jobs.delete("j-b");
    jobMeta.delete("j-a");
  });
});

describe("postToSession", () => {
  it("appends a display entry and sends the message through the session's current handle", () => {
    const calls: unknown[][] = [];
    bindSessionApi("ps1", {
      appendEntry: (...args: unknown[]) => calls.push(["entry", ...args]),
      sendMessage: (...args: unknown[]) => calls.push(["message", ...args])
    } as any);
    postToSession("ps1", "hello", { id: "x" }, false);
    assert.equal(calls.length, 2);
    assert.deepEqual((calls[1][2] as any).triggerTurn, false);
    assert.equal((calls[1][1] as any).content, "hello");
  });

  it("splits the display entry's content from the model-facing message", () => {
    const calls: unknown[][] = [];
    bindSessionApi("ps-split", {
      appendEntry: (...args: unknown[]) => calls.push(["entry", ...args]),
      sendMessage: (...args: unknown[]) => calls.push(["message", ...args])
    } as any);
    postToSession("ps-split", "context body", { id: "y" }, false, "display body");
    const entry = calls.find((c) => c[0] === "entry")!;
    const message = calls.find((c) => c[0] === "message")!;
    assert.equal((entry[2] as any).content, "display body");
    assert.equal((message[1] as any).content, "context body");
  });

  it("is a no-op without a handle and swallows a stale handle's throw", () => {
    postToSession("no-such-session", "x", {}, true);
    bindSessionApi("ps2", {
      appendEntry: () => {
        throw new Error("stale");
      }
    } as any);
    postToSession("ps2", "x", {}, true);
  });
});

describe("posts during a session replacement", () => {
  const recorder = () => {
    const sent: Array<{ content: string; triggerTurn: boolean }> = [];
    const pi = {
      appendEntry: () => {},
      sendMessage: (message: any, opts: any) => sent.push({ content: message.content, triggerTurn: opts.triggerTurn })
    } as any;
    return { sent, pi };
  };

  it("holds a post made between shutdown and the replacement's start, then delivers it there", () => {
    const old = recorder();
    bindSessionApi("old-1", old.pi);
    releaseSessionApi("old-1", old.pi);
    holdPostsFor("old-1");
    postToSession("old-1", "summary", {}, true);
    rehomeJobs("old-1", "new-1");
    const next = recorder();
    bindSessionApi("new-1", next.pi);
    assert.deepEqual(next.sent, [{ content: "summary", triggerTurn: true }]);
    assert.equal(old.sent.length, 0);
  });

  it("resolves a replaced session id to its replacement, so a late post follows the user", () => {
    rehomeJobs("chain-a", "chain-b");
    rehomeJobs("chain-b", "chain-c");
    assert.equal(resolveSessionId("chain-a"), "chain-c");
    const next = recorder();
    bindSessionApi("chain-c", next.pi);
    postToSession("chain-a", "late", {}, false);
    assert.deepEqual(next.sent, [{ content: "late", triggerTurn: false }]);
  });

  it("holds and flushes across /reload, where the session id doesn't change", () => {
    const first = recorder();
    bindSessionApi("reload-1", first.pi);
    releaseSessionApi("reload-1", first.pi);
    holdPostsFor("reload-1");
    postToSession("reload-1", "during reload", {}, true);
    rehomeJobs("reload-1", "reload-1");
    assert.equal(resolveSessionId("reload-1"), "reload-1");
    const second = recorder();
    bindSessionApi("reload-1", second.pi);
    assert.deepEqual(second.sent, [{ content: "during reload", triggerTurn: true }]);
  });

  it("carries a distinct display content through a held post", () => {
    const held = { pi: { appendEntry: () => {}, sendMessage: () => {} } as any };
    bindSessionApi("hold-d", held.pi);
    releaseSessionApi("hold-d", held.pi);
    holdPostsFor("hold-d");
    postToSession("hold-d", "ctx", {}, true, "disp");
    const received: string[] = [];
    const sent: string[] = [];
    bindSessionApi("hold-d", {
      appendEntry: (_t: any, entry: any) => received.push(entry.content),
      sendMessage: (msg: any) => sent.push(msg.content)
    } as any);
    assert.deepEqual(received, ["disp"]);
    assert.deepEqual(sent, ["ctx"]);
  });

  it("drops a post for a session that ended rather than queueing it forever", () => {
    const ended = recorder();
    bindSessionApi("quit-1", ended.pi);
    releaseSessionApi("quit-1", ended.pi);
    postToSession("quit-1", "too late", {}, true);
    const rebound = recorder();
    bindSessionApi("quit-1", rebound.pi);
    assert.equal(rebound.sent.length, 0);
  });
});

const noopPi = () => ({ appendEntry: () => {}, sendMessage: () => {} }) as any;

describe("delivery logging", () => {
  beforeEach(() => {
    logged.length = 0;
  });

  it("returns false and logs post_dropped when no handle is bound and the session is not replacing", () => {
    assert.equal(postToSession("log-none", "x", {}, false), false);
    assert.equal(logged[0].status, "post_dropped");
    assert.match(logged[0].detail, /reason=no-session-handle/);
  });

  it("returns false and logs post_failed with the error when the handle throws", () => {
    bindSessionApi("log-throw", {
      appendEntry: () => {
        throw new Error("stale handle");
      }
    } as any);
    assert.equal(postToSession("log-throw", "x", {}, false), false);
    assert.equal(logged[0].status, "post_failed");
    assert.match(logged[0].detail, /stale handle/);
  });

  it("returns true and logs nothing for a delivered post", () => {
    bindSessionApi("log-ok", noopPi());
    assert.equal(postToSession("log-ok", "x", {}, false), true);
    assert.equal(logged.length, 0);
  });

  it("returns true and logs nothing for a post queued during a replacement", () => {
    const pi = noopPi();
    bindSessionApi("log-held", pi);
    releaseSessionApi("log-held", pi);
    holdPostsFor("log-held");
    assert.equal(postToSession("log-held", "x", {}, false), true);
    assert.equal(logged.length, 0);
  });
});

describe("flush requeue and pending cap", () => {
  beforeEach(() => {
    logged.length = 0;
  });

  it("re-queues a post whose flush throws, then delivers it on the next bind", () => {
    const sent: string[] = [];
    const pi = noopPi();
    pi.sendMessage = (message: any) => sent.push(message.content);
    bindSessionApi("flush-1", pi);
    releaseSessionApi("flush-1", pi);
    holdPostsFor("flush-1");
    postToSession("flush-1", "summary", {}, false);
    bindSessionApi("flush-1", {
      appendEntry: () => {
        throw new Error("boom");
      },
      sendMessage: () => {}
    } as any);
    assert.ok(logged.some((e) => e.status === "post_flush_failed" && /reason=flush-requeue/.test(e.detail)));
    assert.deepEqual(sent, []);
    bindSessionApi("flush-1", pi);
    assert.deepEqual(sent, ["summary"]);
  });

  it("keeps the newest 50 pending posts and logs the cap once per session", () => {
    const sent: string[] = [];
    holdPostsFor("cap-1");
    for (let i = 0; i < 60; i++) postToSession("cap-1", `p${i}`, {}, false);
    const capped = logged.filter((e) => e.status === "post_flush_failed" && /reason=pending-cap/.test(e.detail));
    assert.equal(capped.length, 1);
    const pi = noopPi();
    pi.sendMessage = (message: any) => sent.push(message.content);
    bindSessionApi("cap-1", pi);
    assert.equal(sent.length, 50);
    assert.equal(sent[0], "p10");
    assert.equal(sent[49], "p59");
  });
});

describe("post delivery watchdog", () => {
  it("re-issues a turn-triggering post once when the session settles idle with no turn", () => {
    bindSessionApi("wd-1", noopPi());
    postToSession("wd-1", "summary", { id: "x" }, true, "disp");
    assert.equal(settleAwaitingPosts("wd-1", false), undefined);
    const reposts = settleAwaitingPosts("wd-1", true);
    assert.equal(reposts?.length, 1);
    assert.equal(reposts![0].content, "summary");
    assert.equal(reposts![0].displayContent, "disp");
    assert.equal(settleAwaitingPosts("wd-1", true), undefined);
  });

  it("disarms when a turn starts", () => {
    bindSessionApi("wd-2", noopPi());
    postToSession("wd-2", "x", {}, true);
    noteTurnStarted("wd-2");
    assert.equal(settleAwaitingPosts("wd-2", true), undefined);
  });

  it("never tracks a post without triggerTurn, or one opting out with track: false", () => {
    bindSessionApi("wd-3", noopPi());
    postToSession("wd-3", "a", {}, false);
    postToSession("wd-3", "b", {}, true, undefined, { track: false });
    assert.equal(settleAwaitingPosts("wd-3", true), undefined);
  });

  it("does not track a post that was dropped", () => {
    postToSession("wd-none", "x", {}, true);
    assert.equal(settleAwaitingPosts("wd-none", true), undefined);
  });
});

describe("steerJob", () => {
  afterEach(() => setAdaptersForTest());

  function recordingStdin() {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      }
    }) as Writable & { chunks: string[] };
    stream.chunks = chunks;
    return stream;
  }

  function runningJob(overrides: Record<string, unknown> = {}) {
    const stdin = recordingStdin();
    return {
      stdin,
      job: {
        process: {},
        stdin,
        timeout: 0,
        stop: () => {},
        sessionId: "steer-session",
        status: "running",
        ...overrides
      }
    };
  }

  function register(id: string, job: unknown, model = "sonnet", sessionId = "steer-session") {
    jobs.set(id, job as any);
    jobMeta.set(id, fakeJobMetaEntry({ sessionId, model }));
  }

  function cleanup(id: string) {
    jobs.delete(id);
    jobMeta.delete(id);
  }

  it("writes the adapter's steer and followUp frames to a running job's stdin", async () => {
    setAdaptersForTest([createClaudeAdapter(fakeConfig())]);
    const id = "steer-running";
    const { job, stdin } = runningJob();
    register(id, job);
    try {
      await steerJob(id, "steer-session", "go left instead");
      await steerJob(id, "steer-session", "then report", "followUp");
      assert.equal(stdin.chunks.length, 2);
      assert.deepEqual(JSON.parse(stdin.chunks[0]), {
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "go left instead" }] },
        parent_tool_use_id: null
      });
      assert.equal(JSON.parse(stdin.chunks[1]).shouldQuery, false);
      assert.equal(JSON.parse(stdin.chunks[1]).message.content[0].text, "then report");
    } finally {
      cleanup(id);
    }
  });

  it("rejects a job this session does not own or one that already settled", async () => {
    const id = "steer-gated";
    const { job } = runningJob();
    register(id, job);
    try {
      await assert.rejects(steerJob(id, "other-session", "hi"), /No running pi minion job steer-gated/);
      jobs.get(id)!.status = "finalizing";
      await assert.rejects(steerJob(id, "steer-session", "hi"), /No running pi minion job steer-gated/);
      jobs.delete(id);
      await assert.rejects(steerJob(id, "steer-session", "hi"), /No running pi minion job steer-gated/);
    } finally {
      cleanup(id);
    }
  });

  it("rejects a running job whose channel is missing or already closed", async () => {
    setAdaptersForTest([createClaudeAdapter(fakeConfig())]);
    const id = "steer-no-channel";
    const { job } = runningJob({ stdin: undefined });
    register(id, job);
    try {
      await assert.rejects(steerJob(id, "steer-session", "hi"), /has no open steering channel/);
    } finally {
      cleanup(id);
    }
    const closedId = "steer-closed-channel";
    const { job: closedJob, stdin } = runningJob();
    stdin.end();
    register(closedId, closedJob);
    try {
      await assert.rejects(steerJob(closedId, "steer-session", "hi"), /has no open steering channel/);
    } finally {
      cleanup(closedId);
    }
    // A mid-run stdin write failure (EPIPE) makes job-runner destroy the
    // stream; steering must reject then too, never report delivery.
    const brokenId = "steer-broken-channel";
    const { job: brokenJob, stdin: brokenStdin } = runningJob();
    brokenStdin.destroy();
    register(brokenId, brokenJob);
    try {
      await assert.rejects(steerJob(brokenId, "steer-session", "hi"), /has no open steering channel/);
    } finally {
      cleanup(brokenId);
    }
  });

  it("rejects when the write itself fails, never reporting a broken wire as delivered", async () => {
    // Regression (F4): the stream is neither ended nor destroyed here, so the
    // pre-write checks all pass — only the write callback reveals that the
    // frame never reached the child.
    setAdaptersForTest([createClaudeAdapter(fakeConfig())]);
    const id = "steer-write-fails";
    const failing = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error("write EPIPE"));
      }
    });
    // job-runner.ts always listens; the runner swallowed the same error silently.
    failing.on("error", () => {});
    register(id, { ...runningJob().job, stdin: failing });
    try {
      await assert.rejects(steerJob(id, "steer-session", "hi"), /has no open steering channel/);
    } finally {
      cleanup(id);
    }
  });

  it("rejects an adapter with no steering channel", async () => {
    setAdaptersForTest([createFakeAdapter(fakeConfig({ models: { allowed: [], blocked: [] } }))]);
    const id = "steer-unsupported";
    const { job } = runningJob();
    register(id, job, "fake");
    try {
      await assert.rejects(steerJob(id, "steer-session", "hi"), /Steering is not supported for fake-cli/);
    } finally {
      cleanup(id);
    }
  });
});
