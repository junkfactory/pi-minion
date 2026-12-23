import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { formatModelEffort, formatStepModelLabel, formatStepsModelEffort } from "../src/model-display.js";
import { setAdaptersForTest } from "../src/adapters/registry.js";
import { createClaudeAdapter } from "../src/adapters/claude.js";
import { createAgyAdapter, setAgyModelsForTesting } from "../src/adapters/agy.js";
import { createPiAdapter, setModelRegistry } from "../src/adapters/pi.js";
import { fakeConfig, fakeModelRegistry } from "./fakes.js";

const PERMISSIVE = fakeConfig({ models: { allowed: [], blocked: [] } });

const pinAdapters = () =>
  setAdaptersForTest([
    createClaudeAdapter(PERMISSIVE),
    createAgyAdapter(PERMISSIVE),
    createPiAdapter(PERMISSIVE)
  ]);

beforeEach(() => {
  setModelRegistry(
    fakeModelRegistry([
      { id: "gpt-6-luna", provider: "opencode-go" },
      { id: "gpt-6.1-sol", provider: "openai-codex" },
      { id: "ambiguous-model", provider: "opencode-go" }
    ])
  );
  setAgyModelsForTesting([{ id: "gemini-3-pro" }]);
  pinAdapters();
});

afterEach(() => {
  setAdaptersForTest();
  setModelRegistry(undefined);
  setAgyModelsForTesting(undefined);
});

describe("formatModelEffort", () => {
  it("formats an unresolved claude alias with the adapter command", () => {
    const display = formatModelEffort({ model: "sonnet", effort: "medium" });
    assert.deepEqual(display, {
      modelText: "claude/sonnet",
      effortText: "(medium)",
      text: "claude/sonnet (medium)"
    });
  });

  it("formats an unresolved provider/id with the adapter command", () => {
    const display = formatModelEffort({ model: "opencode-go/gpt-6-luna", effort: "high" });
    assert.equal(display.text, "pi/gpt-6-luna (high)");
  });

  it("formats a resolved claude bare id with its provider", () => {
    const display = formatModelEffort({
      model: "opus",
      resolvedModel: "claude-opus-5-5",
      effort: "high"
    });
    assert.equal(display.text, "claude/claude-opus-5-5 (high)");
  });

  it("formats a resolved agy bare id with its provider", () => {
    const display = formatModelEffort({
      model: "gemini-3-pro",
      resolvedModel: "gemini-3-pro",
      effort: "high"
    });
    assert.equal(display.text, "antigravity/gemini-3-pro (high)");
  });

  it("formats a resolved pi bare id with its catalog provider", () => {
    const display = formatModelEffort({
      model: "luna",
      resolvedModel: "gpt-6-luna",
      effort: "high"
    });
    assert.equal(display.text, "opencode-go/gpt-6-luna (high)");
  });

  it("keeps the explicit provider of a resolved provider/id", () => {
    const display = formatModelEffort({
      model: "gpt-6-sol",
      resolvedModel: "openai-codex/gpt-6.1-sol",
      effort: "high"
    });
    assert.equal(display.text, "openai-codex/gpt-6.1-sol (high)");
  });

  it("keeps a resolved model whose provider cannot be inferred as raw text", () => {
    const display = formatModelEffort({
      model: "mystery",
      resolvedModel: "mystery-model",
      effort: "low"
    });
    assert.equal(display.text, "mystery-model (low)");
  });

  it("leaves placeholder models raw without throwing", () => {
    for (const model of ["?", "-", "n/a"]) {
      const display = formatModelEffort({ model });
      assert.equal(display.modelText, model);
      assert.equal(display.text, model);
      assert.equal(display.effortText, undefined);
    }
  });

  it("leaves models without a registered adapter raw without throwing", () => {
    setAdaptersForTest();
    const display = formatModelEffort({ model: "sonnet", effort: "medium" });
    assert.equal(display.modelText, "sonnet");
    assert.equal(display.text, "sonnet (medium)");
  });

  it("omits the parenthetical for empty, whitespace, or undefined effort", () => {
    for (const effort of [undefined, "", "   "]) {
      const display = formatModelEffort({ model: "sonnet", effort });
      assert.equal(display.modelText, "claude/sonnet");
      assert.equal(display.effortText, undefined);
      assert.equal(display.text, "claude/sonnet");
    }
  });
});

describe("formatStepsModelEffort", () => {
  it("dedupes and joins formatted steps", () => {
    const text = formatStepsModelEffort([
      { model: "sonnet", effort: "medium" },
      { model: "sonnet", effort: "medium" },
      { model: "opencode-go/gpt-6-luna", effort: "high" },
      { model: "sonnet" }
    ]);
    assert.equal(text, "claude/sonnet (medium), pi/gpt-6-luna (high), claude/sonnet");
  });

  it("renders minion-default steps as `minion <name>` and drops nameless empties", () => {
    assert.equal(
      formatStepsModelEffort([
        { model: "", effort: "low", minion: "coder" },
        { model: "  ", minion: "coder" },
        { model: "", effort: "high" },
        { model: "fm", effort: "low" }
      ]),
      "minion coder, fm (low)"
    );
  });

  it("returns an empty string when every step lacks a model and minion", () => {
    assert.equal(formatStepsModelEffort([{ model: "" }, { model: "" }]), "");
  });
});

describe("formatStepModelLabel", () => {
  it("formats the model when one is set", () => {
    assert.equal(formatStepModelLabel({ model: "sonnet", effort: "high" }), "claude/sonnet (high)");
  });

  it("names the minion for an empty-model step and drops a nameless empty one", () => {
    assert.equal(formatStepModelLabel({ model: "", effort: "low", minion: "coder" }), "minion coder");
    assert.equal(formatStepModelLabel({ model: "  ", minion: "coder" }), "minion coder");
    assert.equal(formatStepModelLabel({ model: "", effort: "high" }), "");
  });
});
