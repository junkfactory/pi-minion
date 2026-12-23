import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import source, {
  canDisposeJobUI,
  ensureRegistryReady,
  getPiMinionsArgumentCompletions,
  handlePiMinionsCommand,
  type PiMinionsCommandDeps
} from "../src/pi-minion.js";
import { listMinions, resolveMinion } from "../src/minions.js";
import type { MinionRequest } from "../src/adapters/types.js";
import { listAdapters } from "../src/adapters/registry.js";
import { fakeConfig, fakeCtx } from "./fakes.js";

describe("ensureRegistryReady", () => {
  it("registers adapters even when session_start beats the startup chain's loadConfig()", async () => {
    // Fresh module import: the default export never ran, so bootstrappedConfig
    // is unset — exactly the state session_start sees when /reload fires it
    // before the startup chain resolves. Pre-fix this skipped registration,
    // the startSession loop ran over an empty registry, pi's model registry
    // stayed unseeded, and the whole session answered "models: []" +
    // "Unknown model" for everything.
    await ensureRegistryReady();
    // Detection shells out to the environment (same accepted dependence as
    // registry.test): any dev machine with an agent CLI on PATH registers it.
    assert.ok(listAdapters().length >= 1, "expected the machine's CLIs to register");
  });
});

describe("canDisposeJobUI", () => {
  it("disposes only with no jobs and no unfinished workflow", () => {
    assert.equal(canDisposeJobUI(0, []), true);
    assert.equal(canDisposeJobUI(0, [{ finishedAt: 1 }]), true);
    assert.equal(canDisposeJobUI(1, []), false);
  });

  it("keeps the UI while a workflow is between steps (no job, still running)", () => {
    assert.equal(canDisposeJobUI(0, [{ finishedAt: 1 }, {}]), false);
  });
});

const noopMinionLog = () => {};

async function writeMinionDir(
  files: Record<string, string>
): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "pi-minion-slash-"));
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(dir, `${name}.md`), content);
  }
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function minionFile(extraFrontmatter = ""): string {
  return `---\ndescription: Test minion\n${extraFrontmatter}---\nYou are a test minion.`;
}

function commandCtx(messages: unknown[] = []) {
  const { ctx, state } = fakeCtx();
  (ctx.sessionManager as any).buildSessionProjection = () => ({ messages });
  return { ctx, state };
}

function commandDeps(overrides: Partial<PiMinionsCommandDeps> = {}) {
  const started: Array<{
    request: MinionRequest;
    cwd: string;
    sessionId: string;
    sessionFile: string | undefined;
  }> = [];
  const deps: PiMinionsCommandDeps = {
    listMinions: async () => [],
    resolveMinion: async (name) => {
      throw new Error(`Unknown minion "${name}". Available minions: reviewer.`);
    },
    validateRequest: async (request) => ({ ...request, model: "sonnet", effort: "medium" }),
    loadConfig: async () => fakeConfig(),
    startJob: async (request, cwd, sessionId, sessionFile) => {
      started.push({ request, cwd, sessionId, sessionFile });
      return "job-7";
    },
    ...overrides
  };
  return { deps, started };
}

describe("/pi-minions command", () => {
  it("keeps opening the picker with no arguments", async () => {
    const { ctx, state } = commandCtx();
    const { deps, started } = commandDeps();
    await handlePiMinionsCommand("   ", ctx as any, deps);
    assert.equal(started.length, 0);
    assert.equal(state.notifications.length, 1);
    assert.match(state.notifications[0].msg, /No pi-minion jobs running or scheduled/);
  });

  it("completes minion names only for the first token, filtered by prefix", async () => {
    const { dir, cleanup } = await writeMinionDir({
      reviewer: minionFile("model: sonnet\neffort: medium\n"),
      researcher: minionFile("model: sonnet\neffort: medium\n"),
      writer: minionFile("model: sonnet\neffort: medium\n")
    });
    try {
      const deps = { listMinions: () => listMinions(dir, noopMinionLog) };
      assert.deepEqual(await getPiMinionsArgumentCompletions("re", deps), [
        { value: "researcher", label: "researcher" },
        { value: "reviewer", label: "reviewer" }
      ]);
      assert.deepEqual(await getPiMinionsArgumentCompletions("rev", deps), [
        { value: "reviewer", label: "reviewer" }
      ]);
      assert.equal(await getPiMinionsArgumentCompletions("zzz", deps), null);
      assert.equal(await getPiMinionsArgumentCompletions("reviewer fix this", deps), null);
    } finally {
      await cleanup();
    }
  });

  it("tags agent-lane minions in completions instead of omitting them", async () => {
    const { dir, cleanup } = await writeMinionDir({
      reviewer: minionFile("model: sonnet\neffort: high\n"),
      roughidea: minionFile("effort: medium\n"),
      rustic: minionFile("model: sonnet\n")
    });
    try {
      const deps = { listMinions: () => listMinions(dir, noopMinionLog) };
      assert.deepEqual(await getPiMinionsArgumentCompletions("r", deps), [
        { value: "reviewer", label: "reviewer" },
        { value: "roughidea", label: "roughidea (agent-lane only)" },
        { value: "rustic", label: "rustic (agent-lane only)" }
      ]);
      assert.deepEqual(await getPiMinionsArgumentCompletions("rev", deps), [
        { value: "reviewer", label: "reviewer" }
      ]);
    } finally {
      await cleanup();
    }
  });

  it("rejects a manually-typed non-self-sufficient minion with a user-facing hint", async () => {
    const { dir, cleanup } = await writeMinionDir({ reviewer: minionFile("model: sonnet\n") });
    try {
      const { deps, started } = commandDeps({
        listMinions: () => listMinions(dir, noopMinionLog),
        resolveMinion: (name) => resolveMinion(name, dir, noopMinionLog)
      });
      const { ctx, state } = commandCtx();
      await handlePiMinionsCommand("reviewer do the task", ctx as any, deps);
      assert.equal(started.length, 0);
      assert.equal(state.notifications.length, 1);
      assert.equal(state.notifications[0].type, "info");
      assert.match(state.notifications[0].msg, /Minion "reviewer" defines no effort/);
      assert.match(state.notifications[0].msg, /for the primary agent to classify per run and delegate via run_pi_minion/);
    } finally {
      await cleanup();
    }
  });

  it("notifies the valid names on an unknown minion and spawns nothing", async () => {
    const { dir, cleanup } = await writeMinionDir({ reviewer: minionFile() });
    try {
      const { deps, started } = commandDeps({
        listMinions: () => listMinions(dir, noopMinionLog),
        resolveMinion: (name) => resolveMinion(name, dir, noopMinionLog)
      });
      const { ctx, state } = commandCtx();
      await handlePiMinionsCommand("typo do the task", ctx as any, deps);
      assert.equal(started.length, 0);
      assert.equal(state.notifications.length, 1);
      assert.equal(state.notifications[0].type, "info");
      assert.match(state.notifications[0].msg, /Unknown minion "typo"/);
      assert.match(state.notifications[0].msg, /reviewer/);
    } finally {
      await cleanup();
    }
  });

  it("notifies usage and spawns no job when the task is missing", async () => {
    const { dir, cleanup } = await writeMinionDir({ reviewer: minionFile() });
    try {
      const { deps, started } = commandDeps({
        listMinions: () => listMinions(dir, noopMinionLog)
      });
      const { ctx, state } = commandCtx();
      await handlePiMinionsCommand("reviewer   ", ctx as any, deps);
      assert.equal(started.length, 0);
      assert.equal(state.notifications.length, 1);
      assert.equal(state.notifications[0].type, "info");
      assert.match(state.notifications[0].msg, /Usage: \/pi-minions <name> <task…>/);
      assert.match(state.notifications[0].msg, /Valid names: reviewer \(agent-lane only\)/);
    } finally {
      await cleanup();
    }
  });

  it("spawns the named minion directly with inherited context applied", async () => {
    const { dir, cleanup } = await writeMinionDir({
      reviewer: minionFile("model: sonnet\neffort: medium\ninherit_context: true\n")
    });
    try {
      const { deps, started } = commandDeps({
        listMinions: () => listMinions(dir, noopMinionLog),
        resolveMinion: (name) => resolveMinion(name, dir, noopMinionLog)
      });
      const messages = [
        { role: "user", content: "Review this change" },
        { role: "assistant", content: [{ type: "text", text: "On it." }] }
      ];
      const { ctx, state } = commandCtx(messages);
      await handlePiMinionsCommand("reviewer review this change", ctx as any, deps);
      assert.equal(started.length, 1);
      const call = started[0];
      assert.equal(call.request.minion, "reviewer");
      assert.equal(call.request.task, "review this change");
      assert.equal(call.request.workspace, ctx.cwd);
      assert.equal(call.request.context, "User:\nReview this change\n\nAssistant:\nOn it.");
      assert.equal(call.cwd, ctx.cwd);
      assert.equal(call.sessionId, "test-session");
      assert.equal(call.sessionFile, undefined);
      assert.equal(state.notifications.length, 1);
      assert.equal(state.notifications[0].type, "info");
      assert.equal(
        state.notifications[0].msg,
        "Pi minion job job-7 running in the background — its result posts to this transcript when it finishes."
      );
    } finally {
      await cleanup();
    }
  });

  it("notifies validation errors from validateRequest", async () => {
    const { ctx, state } = commandCtx();
    const { deps, started } = commandDeps({
      resolveMinion: async () => ({
        name: "reviewer",
        description: "Test",
        model: "sonnet",
        effort: "medium",
        body: "Prompt"
      }),
      validateRequest: async () => {
        throw new Error(
          "context is required unless the named minion's file defines inherit_context — call help_pi_minion"
        );
      }
    });
    await handlePiMinionsCommand("reviewer do it", ctx as any, deps);
    assert.equal(started.length, 0);
    assert.equal(state.notifications.length, 1);
    assert.equal(state.notifications[0].type, "error");
    assert.match(state.notifications[0].msg, /context is required/);
  });
});

describe("/pi-minions registration", () => {
  it("overloads the command with direct-run description and completions", () => {
    const commands = new Map<string, any>();
    const pi = {
      on() {},
      registerShortcut() {},
      registerEntryRenderer() {},
      registerCommand(name: string, opts: any) {
        commands.set(name, opts);
      },
      registerTool() {},
      appendEntry() {},
      sendMessage() {}
    } as any;
    source(pi);
    const command = commands.get("pi-minions");
    assert.ok(command);
    assert.equal(
      command.description,
      "With no arguments: browse running pi-minion jobs. With arguments: /pi-minions <name> <task…> — run a named minion (help_pi_minion lists them) directly on a task."
    );
    assert.equal(typeof command.getArgumentCompletions, "function");
    assert.equal(typeof command.handler, "function");
  });
});
