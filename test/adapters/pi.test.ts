import assert from "node:assert/strict";
import { describe, it, beforeEach, afterEach } from "node:test";
import {
  abortFrame,
  buildArgs,
  createPiAdapter,
  describePolicy,
  describeUnsupported,
  environment,
  followUpFrame,
  parseLine,
  promptFrame,
  rawOwnsModel,
  setModelRegistry,
  steerFrame
} from "../../src/adapters/pi.js";
import { fakeModelRegistry } from "../fakes.js";
import type { MinionConfig, MinionRequest } from "../../src/adapters/types.js";

function fakeConfig(overrides: Partial<MinionConfig> = {}): MinionConfig {
  return {
    models: { allowed: ["gpt-6-luna", "gpt-5.6-terra"] },
    allowedTools: [],
    maxBudgetUsd: 5,
    timeoutMs: 900_000,
    ...overrides
  };
}

function fakeRequest(overrides: Partial<MinionRequest> = {}): MinionRequest {
  return {
    task: "Explore the repo",
    workspace: "/tmp/workspace",
    model: "gpt-6-luna",
    effort: "medium",
    ...overrides
  } as MinionRequest;
}

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

// Ownership/enumeration assertions are about the CLI-intrinsic claim, so
// they run on an adapter built with empty filters; the config-gated cases
// below build their own.
const ungated = createPiAdapter(fakeConfig({ models: { allowed: [], blocked: [] } }));

describe("ownsModel", () => {
  beforeEach(() => {
    setModelRegistry(
      fakeModelRegistry([
        { id: "gpt-6-luna", provider: "opencode-go" },
        { id: "gpt-5.6-luna", provider: "opencode-go" },
        { id: "gpt-6.1-sol", provider: "openai-codex" },
        { id: "claude-sonnet-5-5", provider: "anthropic" }
      ])
    );
  });

  afterEach(() => {
    setModelRegistry(undefined);
  });

  it("claims bare ids that exist in the available catalog", () => {
    assert.equal(ungated.ownsModel("gpt-6-luna"), true);
    assert.equal(ungated.ownsModel("GPT-6-LUNA"), true);
  });

  it("claims provider/id references that exist in the catalog", () => {
    assert.equal(ungated.ownsModel("openai-codex/gpt-6.1-sol"), true);
    assert.equal(ungated.ownsModel("amazon-bedrock/global.anthropic.claude-opus-5-5"), false);
  });

  it("claims provider/alias references pi itself resolves (opencode-go/luna → gpt-6-luna)", () => {
    // pi accepts provider/alias (`pi auth check --model opencode-go/luna` →
    // ready), so a bare `id ===` slash match would reject a model pi runs.
    assert.equal(ungated.ownsModel("opencode-go/luna"), true);
    assert.equal(ungated.ownsModel("opencode-go/gpt-6-luna"), true);
    assert.equal(ungated.ownsModel("openai-codex/luna"), false);
    assert.equal(ungated.ownsModel("opencode-go/sol"), false);
  });

  it("claims short aliases a catalog id ends with (pi fuzzy-matches at spawn)", () => {
    assert.equal(ungated.ownsModel("luna"), true);
    assert.equal(ungated.ownsModel("sol"), true);
    assert.equal(ungated.ownsModel("terra"), false);
    assert.equal(ungated.ownsModel("astra"), false);
  });

  it("gates ownsModel against the bound config without touching the raw claim", () => {
    const adapter = createPiAdapter(
      fakeConfig({ models: { allowed: [], blocked: ["gpt-6-luna"] } })
    );
    assert.equal(adapter.ownsModel("gpt-6-luna"), false);
    assert.equal(adapter.rawOwnsModel("gpt-6-luna"), true);
  });

  it("claims nothing without a captured registry", () => {
    setModelRegistry(undefined);
    assert.equal(ungated.ownsModel("gpt-6-luna"), false);
    assert.equal(ungated.ownsModel("luna"), false);
    assert.equal(ungated.ownsModel("openai-codex/gpt-6.1-sol"), false);
  });

  it("claude/gemini ids stay with the claude and agy adapters by check order", () => {
    assert.equal(ungated.ownsModel("claude-sonnet-5-5"), true);
    assert.equal(ungated.ownsModel("gpt-oss"), false);
    assert.equal(ungated.ownsModel("gpt-oss-120b"), false);
    assert.equal(ungated.ownsModel("haiku"), false);
    assert.equal(ungated.ownsModel("gemini-flash"), false);
  });
});

describe("rawOwnsModel / availableModels (config-gated)", () => {
  beforeEach(() => {
    setModelRegistry(
      fakeModelRegistry([
        { id: "gpt-6-luna", provider: "opencode-go" },
        { id: "gpt-5.6-luna", provider: "opencode-go" },
        { id: "gpt-6.1-sol", provider: "openai-codex" }
      ])
    );
  });

  afterEach(() => {
    setModelRegistry(undefined);
  });

  it("raw claim is ungated (a config-blocked model stays a raw claim)", () => {
    assert.equal(rawOwnsModel("gpt-6-luna"), true);
    assert.equal(rawOwnsModel("luna"), true);
    assert.equal(rawOwnsModel("totally-unknown"), false);
  });

  it("enumerates provider-qualified refs in registry order (never bare ids or derived aliases) for help_pi_minion", () => {
    // Aliases like "luna"/"sol"/"pro" are deliberately absent: pi
    // fuzzy-resolves them at spawn, so enumerating one could drift to a
    // different version over time.
    setModelRegistry(
      fakeModelRegistry([
        { id: "gpt-6-luna", provider: "openai-codex" },
        { id: "gpt-6.1-sol", provider: "openai-codex" },
        { id: "gemini-3.1-pro", provider: "google" },
        { id: "claude-opus-5-5", provider: "anthropic" }
      ])
    );
    try {
      assert.deepEqual(ungated.availableModels(), [
        "openai-codex/gpt-6-luna",
        "openai-codex/gpt-6.1-sol",
        "google/gemini-3.1-pro",
        "anthropic/claude-opus-5-5"
      ]);
    } finally {
      setModelRegistry(undefined);
    }
  });

  it("intersects an allowlist with the raw claim: an enumerated bare entry lists qualified", () => {
    // "luna" is raw-owned (a catalog id ends with it) but deliberately not
    // enumerated in the default universe — an explicit allowlist that names
    // it still surfaces it, qualified to keep the help list uniform.
    const adapter = createPiAdapter(fakeConfig({ models: { allowed: ["luna", "totally-unknown"], blocked: [] } }));
    assert.deepEqual(adapter.availableModels(), ["opencode-go/luna"]);
  });

  it("is empty when every provider is config-blocked", () => {
    const adapter = createPiAdapter(
      fakeConfig({
        models: { allowed: [], blocked: [] },
        providers: { allowed: [], blocked: ["opencode-go", "openai-codex"] }
      })
    );
    assert.deepEqual(adapter.availableModels(), []);
    assert.equal(adapter.ownsModel("gpt-6-luna"), false);
  });

  it("expands globs against the catalog, judged per provider", () => {
    setModelRegistry(
      fakeModelRegistry([
        { id: "gpt-6-luna", provider: "opencode-go" },
        { id: "gpt-6-luna", provider: "opencode" },
        { id: "jev-latest", provider: "opencode" }
      ])
    );
    try {
      const adapter = createPiAdapter(
        fakeConfig({ models: { allowed: ["opencode-go/*", "opencode/jev*"], blocked: [] } })
      );
      assert.deepEqual(adapter.availableModels(), ["opencode-go/gpt-6-luna", "opencode/jev-latest"]);
    } finally {
      setModelRegistry(undefined);
    }
  });

  it("expands a mid-glob against the catalog", () => {
    setModelRegistry(
      fakeModelRegistry([
        { id: "gpt-6-luna", provider: "opencode" },
        { id: "gpt-5-codex", provider: "opencode" }
      ])
    );
    try {
      const adapter = createPiAdapter(
        fakeConfig({ models: { allowed: ["opencode/gpt-*-luna"], blocked: [] } })
      );
      const models = adapter.availableModels();
      assert.ok(models.includes("opencode/gpt-6-luna"), `mid-glob ref missing: ${models.join(", ")}`);
      assert.ok(
        !models.includes("opencode/gpt-5-codex"),
        `non-matching ref leaked: ${models.join(", ")}`
      );
    } finally {
      setModelRegistry(undefined);
    }
  });

  it("matches a bare pattern against the bare id too, not just the qualified ref (N6)", () => {
    setModelRegistry(
      fakeModelRegistry([
        { id: "gpt-6-luna", provider: "opencode-go" },
        { id: "gpt-6-luna", provider: "opencode" },
        { id: "jev-latest", provider: "opencode" }
      ])
    );
    try {
      const adapter = createPiAdapter(fakeConfig({ models: { allowed: ["gpt-6*"], blocked: [] } }));
      const models = adapter.availableModels();
      assert.ok(
        models.includes("opencode-go/gpt-6-luna"),
        `bare pattern failed to reach the qualified ref: ${models.join(", ")}`
      );
    } finally {
      setModelRegistry(undefined);
    }
  });

  it("a bare allowlist entry still gates the qualified request (N2)", () => {
    const adapter = createPiAdapter(fakeConfig({ models: { allowed: ["gpt-6-luna"], blocked: [] } }));
    assert.equal(adapter.ownsModel("opencode-go/gpt-6-luna"), true);
  });

  it("a qualified models.blocked entry hides its provider's models (issue #2)", () => {
    setModelRegistry(
      fakeModelRegistry([
        { id: "claude-haiku-4.5", provider: "github-copilot" },
        { id: "claude-opus-5-5", provider: "anthropic" }
      ])
    );
    try {
      const adapter = createPiAdapter(fakeConfig({ models: { allowed: [], blocked: ["github-copilot/claude*"] } }));
      assert.equal(adapter.ownsModel("github-copilot/claude-haiku-4.5"), false);
      assert.equal(rawOwnsModel("github-copilot/claude-haiku-4.5"), true);
      assert.deepEqual(adapter.availableModels(), ["anthropic/claude-opus-5-5"]);
    } finally {
      setModelRegistry(undefined);
    }
  });

  it("a qualified models.blocked entry is provider-scoped: other providers' matching bare ids stay", () => {
    setModelRegistry(
      fakeModelRegistry([
        { id: "claude-haiku-4.5", provider: "github-copilot" },
        { id: "claude-opus-5-5", provider: "anthropic" }
      ])
    );
    try {
      const adapter = createPiAdapter(fakeConfig({ models: { allowed: [], blocked: ["github-copilot/claude*"] } }));
      assert.equal(adapter.ownsModel("anthropic/claude-opus-5-5"), true);
      assert.ok(adapter.availableModels().includes("anthropic/claude-opus-5-5"));
    } finally {
      setModelRegistry(undefined);
    }
  });

  it("a bare models.blocked entry blocks every provider whose bare id it matches", () => {
    setModelRegistry(
      fakeModelRegistry([
        { id: "claude-haiku-4.5", provider: "github-copilot" },
        { id: "claude-opus-5-5", provider: "anthropic" }
      ])
    );
    try {
      const adapter = createPiAdapter(fakeConfig({ models: { allowed: [], blocked: ["claude*"] } }));
      assert.equal(adapter.ownsModel("github-copilot/claude-haiku-4.5"), false);
      assert.equal(adapter.ownsModel("anthropic/claude-opus-5-5"), false);
      assert.deepEqual(adapter.availableModels(), []);
    } finally {
      setModelRegistry(undefined);
    }
  });

  it("a bare request is blocked when every provider it resolves to is blocked (issue #2, bare form)", () => {
    setModelRegistry(
      fakeModelRegistry([
        { id: "claude-haiku-4.5", provider: "github-copilot" },
        { id: "claude-opus-5-5", provider: "anthropic" }
      ])
    );
    try {
      const adapter = createPiAdapter(fakeConfig({ models: { allowed: [], blocked: ["github-copilot/claude*"] } }));
      assert.equal(adapter.ownsModel("claude-haiku-4.5"), false);
      assert.equal(adapter.ownsModel("claude-opus-5-5"), true);
    } finally {
      setModelRegistry(undefined);
    }
  });

  it("a bare request shared by a blocked and an allowed provider stays claimable (pi resolves at spawn)", () => {
    setModelRegistry(
      fakeModelRegistry([
        { id: "gpt-6-luna", provider: "opencode-go" },
        { id: "gpt-6-luna", provider: "opencode" }
      ])
    );
    try {
      const adapter = createPiAdapter(fakeConfig({ models: { allowed: [], blocked: ["opencode-go/*"] } }));
      assert.equal(adapter.ownsModel("gpt-6-luna"), true);
      assert.equal(adapter.ownsModel("opencode-go/gpt-6-luna"), false);
    } finally {
      setModelRegistry(undefined);
    }
  });

  it("models.blocked matching is case-insensitive on both forms", () => {
    setModelRegistry(
      fakeModelRegistry([
        { id: "claude-haiku-4.5", provider: "github-copilot" },
        { id: "claude-opus-5-5", provider: "anthropic" }
      ])
    );
    try {
      const adapter = createPiAdapter(
        fakeConfig({ models: { allowed: [], blocked: ["GITHUB-COPILOT/CLAUDE*"] } })
      );
      assert.equal(adapter.ownsModel("github-copilot/claude-haiku-4.5"), false);
      assert.equal(adapter.ownsModel("claude-haiku-4.5"), false);
      assert.equal(adapter.ownsModel("anthropic/claude-opus-5-5"), true);
    } finally {
      setModelRegistry(undefined);
    }
  });

  it("a bare allowlist entry and a qualified block coexist (the 0.7.2 changelog scenario)", () => {
    setModelRegistry(
      fakeModelRegistry([
        { id: "claude-haiku-4.5", provider: "github-copilot" },
        { id: "claude-opus-5-5", provider: "anthropic" }
      ])
    );
    try {
      const adapter = createPiAdapter(
        fakeConfig({ models: { allowed: ["claude-opus-5-5"], blocked: ["github-copilot/claude*"] } })
      );
      assert.deepEqual(adapter.availableModels(), ["anthropic/claude-opus-5-5"]);
      assert.equal(adapter.ownsModel("anthropic/claude-opus-5-5"), true);
      assert.equal(adapter.ownsModel("github-copilot/claude-haiku-4.5"), false);
      assert.equal(adapter.ownsModel("claude-haiku-4.5"), false);
    } finally {
      setModelRegistry(undefined);
    }
  });

  it("a bare allowed pattern expands across providers, then the qualified block prunes", () => {
    setModelRegistry(
      fakeModelRegistry([
        { id: "claude-haiku-4.5", provider: "github-copilot" },
        { id: "claude-opus-5-5", provider: "anthropic" }
      ])
    );
    try {
      const adapter = createPiAdapter(
        fakeConfig({ models: { allowed: ["claude*"], blocked: ["github-copilot/claude*"] } })
      );
      assert.deepEqual(adapter.availableModels(), ["anthropic/claude-opus-5-5"]);
    } finally {
      setModelRegistry(undefined);
    }
  });

  it("an alias request is blocked through the concrete ids it resolves to", () => {
    setModelRegistry(fakeModelRegistry([{ id: "gpt-6-luna", provider: "opencode-go" }]));
    try {
      const qualified = createPiAdapter(
        fakeConfig({ models: { allowed: [], blocked: ["opencode-go/gpt-6-luna"] } })
      );
      assert.equal(qualified.ownsModel("gpt-6-luna"), false);
      assert.equal(qualified.ownsModel("luna"), false);
      assert.equal(qualified.ownsModel("opencode-go/luna"), false);
      assert.deepEqual(qualified.availableModels(), []);
      // a bare entry reaches the alias through the resolved refs' bare ids
      const bare = createPiAdapter(fakeConfig({ models: { allowed: [], blocked: ["gpt-6-luna"] } }));
      assert.equal(bare.ownsModel("luna"), false);
      assert.equal(bare.ownsModel("opencode-go/luna"), false);
    } finally {
      setModelRegistry(undefined);
    }
  });

  it("an exact bare id is judged against its exact entries alone, not suffix-matching siblings", () => {
    setModelRegistry(
      fakeModelRegistry([
        { id: "gpt-6-luna", provider: "opencode-go" },
        { id: "x-gpt-6-luna", provider: "opencode" }
      ])
    );
    try {
      const adapter = createPiAdapter(
        fakeConfig({ models: { allowed: [], blocked: ["opencode-go/gpt-6-luna"] } })
      );
      assert.equal(adapter.ownsModel("gpt-6-luna"), false);
      assert.equal(adapter.ownsModel("opencode-go/gpt-6-luna"), false);
      // the unblocked sibling keeps its claim under both forms
      assert.equal(adapter.ownsModel("x-gpt-6-luna"), true);
      assert.equal(adapter.ownsModel("opencode/x-gpt-6-luna"), true);
    } finally {
      setModelRegistry(undefined);
    }
  });

  it("an alias shared by a blocked and an unblocked version stays claimable (pi resolves at spawn)", () => {
    setModelRegistry(
      fakeModelRegistry([
        { id: "gpt-6-luna", provider: "opencode-go" },
        { id: "gpt-6.1-luna", provider: "opencode-go" }
      ])
    );
    try {
      const adapter = createPiAdapter(
        fakeConfig({ models: { allowed: [], blocked: ["opencode-go/gpt-6-luna"] } })
      );
      assert.equal(adapter.ownsModel("luna"), true);
      assert.equal(adapter.ownsModel("opencode-go/luna"), true);
      // a bare entry that matches only one resolved version also leaves the alias claimable
      const bareEntry = createPiAdapter(fakeConfig({ models: { allowed: [], blocked: ["gpt-6-luna"] } }));
      assert.equal(bareEntry.ownsModel("luna"), true);
    } finally {
      setModelRegistry(undefined);
    }
  });
});

describe("buildArgs", () => {
  it("runs rpc mode ephemerally with no extensions", () => {
    const args = buildArgs(fakeRequest(), fakeConfig());
    assert.equal(flagValue(args, "--mode"), "rpc");
    assert.ok(args.includes("--no-session"));
    assert.ok(args.includes("--no-extensions"));
  });

  it("passes the model through and maps effort to --thinking", () => {
    const args = buildArgs(fakeRequest({ model: "openai-codex/gpt-6-sol", effort: "low" }), fakeConfig());
    assert.equal(flagValue(args, "--model"), "openai-codex/gpt-6-sol");
    assert.equal(flagValue(args, "--thinking"), "low");
  });

  it("passes short aliases through for pi's own pattern matching to resolve", () => {
    for (const alias of ["luna", "terra", "sol", "astra"]) {
      assert.equal(flagValue(buildArgs(fakeRequest({ model: alias }), fakeConfig()), "--model"), alias);
    }
  });

  it("passes the request's effort through to --thinking", () => {
    const args = buildArgs(fakeRequest({ effort: "high" }), fakeConfig());
    assert.equal(flagValue(args, "--thinking"), "high");
  });

  it("appends the minion prompt to the system prompt", () => {
    const args = buildArgs(fakeRequest(), fakeConfig());
    assert.match(flagValue(args, "--append-system-prompt") ?? "", /no later turn to report back in/);
  });

  it("carries the concise-summary standing instruction in the appended system prompt", () => {
    const args = buildArgs(fakeRequest(), fakeConfig());
    const systemPrompt = flagValue(args, "--append-system-prompt") ?? "";
    assert.match(systemPrompt, /context-constrained orchestrator/);
    assert.match(systemPrompt, /covering outcome, key findings or changed files, verification .*?blockers/);
  });

  it("uses a named agent's system prompt when the request supplies one", () => {
    const agentPrompt = "You are a code review specialist.\n\nUse available tools as needed.";
    const args = buildArgs(fakeRequest({ systemPrompt: agentPrompt }), fakeConfig());
    assert.equal(flagValue(args, "--append-system-prompt"), agentPrompt);
  });

  it("keeps the task out of argv — it travels over stdin instead", () => {
    const args = buildArgs(fakeRequest({ task: "-x do it", context: "some evidence" }), fakeConfig());
    assert.ok(!args.includes("--"));
    assert.ok(!args.includes("-x do it"));
    assert.ok(!args.join(" ").includes("some evidence"));
  });

  it("never emits --tools or a budget flag — allowedTools uses Claude tool names", () => {
    const args = buildArgs(fakeRequest(), fakeConfig({ allowedTools: ["Bash"] }));
    assert.ok(!args.includes("--tools"));
    assert.ok(!args.includes("--max-budget-usd"));
  });

  it("spreads adapterArgs.pi as the last argv entries", () => {
    const args = buildArgs(fakeRequest(), fakeConfig({ adapterArgs: { pi: { args: ["--verbose"], preExec: [] } } }));
    assert.equal(args.at(-1), "--verbose");
    assert.ok(!buildArgs(fakeRequest(), fakeConfig()).includes("--verbose"));
  });

  it("never leaks adapterArgs.pi.preExec into the adapter argv", () => {
    const args = buildArgs(
      fakeRequest(),
      fakeConfig({ adapterArgs: { pi: { args: [], preExec: ["env", "-u", "AWS_PROFILE"] } } })
    );
    assert.ok(!args.includes("env"));
    assert.ok(!args.includes("-u"));
    assert.ok(!args.includes("AWS_PROFILE"));
  });
});

describe("stdin channel frames", () => {
  // One newline-terminated JSON object per line, per pi's rpc docs; the
  // capture against pi 1.5.0 --mode rpc confirmed the prompt frame is answered
  // with a `{"type":"response",…}` ack and that steer/follow_up queue.
  it("builds the prompt, steer, follow_up and abort commands", () => {
    assert.equal(promptFrame("hi"), '{"type":"prompt","message":"hi"}\n');
    assert.equal(steerFrame("stop"), '{"type":"steer","message":"stop"}\n');
    assert.equal(followUpFrame("then"), '{"type":"follow_up","message":"then"}\n');
    assert.equal(abortFrame(), '{"type":"abort"}\n');
  });

  it("escapes a message that would otherwise break the line framing", () => {
    const line = promptFrame('line1\nline2 "quoted"');
    assert.equal(line.trim().split("\n").length, 1);
    assert.equal(JSON.parse(line).message, 'line1\nline2 "quoted"');
  });

  it("stdinPrompt carries the resolved task text, context included", () => {
    const adapter = createPiAdapter(fakeConfig());
    const frame = adapter.stdinPrompt?.({
      task: "Explore the repo",
      workspace: "/tmp/workspace",
      model: "sonnet",
      effort: "medium",
      context: "some evidence"
    });
    assert.equal(frame, promptFrame("Explore the repo\n\nContext:\nsome evidence"));
  });

  it("exposes the cap-stop and steering frames through the adapter interface", () => {
    const adapter = createPiAdapter(fakeConfig());
    assert.equal(adapter.capStopFrame?.(), abortFrame());
    assert.equal(adapter.steerFrame?.("stop", "steer"), steerFrame("stop"));
    assert.equal(adapter.steerFrame?.("then", "followUp"), followUpFrame("then"));
  });
});

describe("describeUnsupported", () => {
  it("warns about the missing budget ceiling and tool allowlist", () => {
    const warnings = describeUnsupported(fakeRequest(), fakeConfig());
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /maxBudgetUsd is unenforced/);
    assert.match(warnings[1], /auto-approved/);
  });
});

describe("describePolicy", () => {
  it("turns each unenforced capability into an instruction", () => {
    const policies = describePolicy(fakeRequest(), fakeConfig());
    assert.equal(policies.length, 2);
    assert.match(policies[0], /no cost ceiling/);
    assert.match(policies[0], /maxTurns/);
    assert.match(policies[0], /cheap model/);
    assert.match(policies[1], /auto-approved/);
    assert.match(policies[1], /verify the result/);
  });

  it("is exposed on the adapter so a run renders it", () => {
    const adapter = createPiAdapter(fakeConfig());
    assert.equal(adapter.describePolicy?.(fakeRequest(), fakeConfig()).length, 2);
  });
});

describe("environment", () => {
  it("passes PI_CODING_AGENT_DIR but not ANTHROPIC_API_KEY", () => {
    const original = { ...process.env };
    process.env.ANTHROPIC_API_KEY = "sk-test";
    process.env.PI_CODING_AGENT_DIR = "/tmp/pi-agent";
    try {
      const env = environment();
      assert.ok(!("ANTHROPIC_API_KEY" in env));
      assert.equal(env.PI_CODING_AGENT_DIR, "/tmp/pi-agent");
    } finally {
      for (const name of ["ANTHROPIC_API_KEY", "PI_CODING_AGENT_DIR"]) {
        if (original[name] === undefined) delete process.env[name];
        else process.env[name] = original[name];
      }
    }
  });
});

const usage = (input: number, output: number, cacheRead: number, total: number) => ({
  input,
  output,
  cacheRead,
  cacheWrite: 0,
  reasoning: 0,
  totalTokens: input + output + cacheRead,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total }
});

describe("parseLine", () => {
  it("drops rpc channel records — they are acks, not events", () => {
    // Captured from pi 1.5.0 --mode rpc: the first stdout line answers the
    // prompt command, and a steer/follow_up is acknowledged after the run
    // settled. Neither may reach the normalized event path.
    assert.deepEqual(
      parseLine(
        JSON.stringify({ type: "response", command: "prompt", success: true, data: { disposition: "started" } })
      ),
      []
    );
    assert.deepEqual(
      parseLine(JSON.stringify({ type: "queue_update", steering: ["also say: steered"], followUp: [] })),
      []
    );
  });

  it("ignores malformed and unrelated lines", () => {
    assert.deepEqual(parseLine("not json"), []);
    assert.deepEqual(parseLine(JSON.stringify({ type: "session", version: 3, id: "x" })), []);
    assert.deepEqual(parseLine(JSON.stringify({ type: "turn_end" })), []);
  });

  it("maps turn_start to turnStart and agent_settled to runSettled", () => {
    assert.deepEqual(parseLine(JSON.stringify({ type: "turn_start" })), [{ kind: "turnStart" }]);
    assert.deepEqual(parseLine(JSON.stringify({ type: "agent_settled", aborted: false })), [
      { kind: "runSettled", aborted: false }
    ]);
    assert.deepEqual(parseLine(JSON.stringify({ type: "agent_settled", aborted: true })), [
      { kind: "runSettled", aborted: true }
    ]);
    assert.deepEqual(parseLine(JSON.stringify({ type: "agent_settled" })), [
      { kind: "runSettled", aborted: undefined }
    ]);
  });

  it("maps streamed text and thinking updates", () => {
    const update = (assistantMessageEvent: object) =>
      parseLine(JSON.stringify({ type: "message_update", usage: usage(0, 0, 0, 0), assistantMessageEvent }));
    assert.deepEqual(update({ type: "text_start", contentIndex: 0 }), [{ kind: "textBlockStart" }]);
    assert.deepEqual(update({ type: "text_delta", contentIndex: 0, delta: "OK" }), [
      { kind: "text", text: "OK" }
    ]);
    assert.deepEqual(update({ type: "thinking_delta", contentIndex: 0, delta: "hmm" }), [{ kind: "thinking" }]);
    assert.deepEqual(update({ type: "toolcall_delta", contentIndex: 0, delta: "{" }), []);
  });

  it("emits model, usageDelta and result for a final assistant message_end", () => {
    const line = JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "OK" }],
        model: "gpt-6-luna",
        responseModel: null,
        provider: "openai-codex",
        usage: usage(258, 5, 3584, 0.00006),
        stopReason: "stop"
      }
    });
    assert.deepEqual(parseLine(line), [
      { kind: "model", model: "gpt-6-luna" },
      { kind: "usageDelta", delta: { input: 258, output: 5, cacheWrite: 0, cacheRead: 3584 } },
      { kind: "result", result: "OK" }
    ]);
  });

  it("emits an error event for a failed assistant message_end", () => {
    const failed = JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Region is missing" }
    });
    assert.deepEqual(parseLine(failed), [{ kind: "error", message: "Region is missing" }]);
  });

  it("emits a generic error event when the failed message has no errorMessage", () => {
    const failed = JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [], stopReason: "error" }
    });
    assert.deepEqual(parseLine(failed), [
      { kind: "error", message: "the model turn failed before producing a result" }
    ]);
  });

  it("emits no result for a tool-use turn or a user message_end", () => {
    const toolTurn = JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }],
        model: "gpt-6-luna",
        responseModel: "gpt-6-luna-2026",
        usage: usage(10, 2, 0, 0.001),
        stopReason: "toolUse"
      }
    });
    assert.deepEqual(parseLine(toolTurn), [
      { kind: "model", model: "gpt-6-luna-2026" },
      { kind: "usageDelta", delta: { input: 10, output: 2, cacheWrite: 0, cacheRead: 0 } }
    ]);
    const userEnd = JSON.stringify({ type: "message_end", message: { role: "user", content: "hi" } });
    assert.deepEqual(parseLine(userEnd), []);
  });

  it("maps tool execution start/end", () => {
    const start = JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "echo hi" }
    });
    assert.deepEqual(parseLine(start), [
      { kind: "toolUse", id: "c1", name: "bash", args: { command: "echo hi" } }
    ]);
    const end = JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "hi\n" }] },
      isError: false
    });
    assert.deepEqual(parseLine(end), [{ kind: "toolResult", id: "c1", output: "hi\n", isError: false }]);
  });

  it("sums assistant usage and cost per model at agent_end", () => {
    const line = JSON.stringify({
      type: "agent_end",
      willRetry: false,
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", model: "gpt-6-luna", usage: usage(100, 10, 0, 0.25) },
        { role: "toolResult", content: [] },
        { role: "assistant", model: "gpt-6-luna", usage: usage(50, 5, 20, 0.5) }
      ]
    });
    assert.deepEqual(parseLine(line), [
      {
        kind: "usage",
        usage: {
          totalCostUsd: 0.75,
          inputTokens: 150,
          outputTokens: 15,
          cacheWriteTokens: 0,
          cacheReadTokens: 20,
          perModel: [
            {
              model: "gpt-6-luna",
              costUsd: 0.75,
              inputTokens: 150,
              outputTokens: 15,
              cacheWriteTokens: 0,
              cacheReadTokens: 20
            }
          ]
        }
      }
    ]);
  });
});
