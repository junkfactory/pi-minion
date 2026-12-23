import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setAdaptersForTest } from "../src/adapters/registry.js";
import { setModelRegistry } from "../src/adapters/pi.js";
import { createPiAdapter } from "../src/adapters/pi.js";
import { fakeConfig, fakeModelRegistry } from "./fakes.js";
import {
  formatWorkflowConfirm,
  formatWorkflowLabel,
  workflowPickerRows,
  workflowForJobId,
  workflowStepTitle,
  formatWorkflowPlan,
  formatWorkflowScheduleLines,
  isWorkflowRunning,
  newWorkflow,
  pruneWorkflows,
  formatWorkflowSummary,
  MAX_WORKFLOW_STEPS,
  referencedStepIds,
  rehomeWorkflows,
  renderStepTask,
  terminalStepIds,
  resolveOwnedWorkflow,
  validateScheduledWorkflowGraph,
  validateWorkflowGraph,
  workflowIdsOwnedBySession,
  workflowStages,
  workflowStatus,
  workflows,
  workflowWidgetStatus,
  workflowBudget,
  unenforcedStepIds,
  validateWorkflowMaxTurns,
  withEffectiveLimits,
  type MinionWorkflow,
  type WorkflowStepDef
} from "../src/workflow-store.js";

const config = { maxBudgetUsd: 5, timeoutMs: 600_000 };

// ownsModel routes against the captured catalog — seed one covering the
// pi-adapter models these tests reference (files run in isolated test
// processes, so no cleanup needed).
setModelRegistry(fakeModelRegistry([{ id: "gpt-5", provider: "openai-codex" }]));

// The registry starts empty now; pin a config-bound pi adapter so
// modelEnforcesBudget's default lookup (resolveAdapterForModel) resolves
// deterministically: gpt-5 → pi (no cost ceiling), unclaimed models →
// catch → enforced.
setAdaptersForTest([createPiAdapter(fakeConfig({ models: { allowed: [], blocked: [] } }))]);

function def(...steps: Array<Partial<WorkflowStepDef> & { id: string }>): WorkflowStepDef[] {
  return steps.map(
    (step) => ({ task: `Task ${step.id}`, model: "sonnet", effort: "medium", ...step }) as WorkflowStepDef
  );
}

function fakeWorkflow(overrides: Partial<MinionWorkflow> = {}): MinionWorkflow {
  return {
    title: "Review MR",
    context: "No prior context.",
    maxResultPreviewBytes: 50_000,
    cwd: "/w",
    sessionId: "s1",
    steps: [
      { id: "bugs", task: "t", model: "sonnet", effort: "medium", dependsOn: [], status: "done", reportPath: "/r/bugs.md" },
      { id: "verify", task: "t", model: "luna", effort: "low", dependsOn: ["bugs"], status: "running", jobId: "j2" }
    ],
    startedAt: 0,
    cancelled: false,
    ...overrides
  };
}

describe("validateWorkflowGraph", () => {
  it("accepts a valid graph", () => {
    validateWorkflowGraph(def({ id: "a" }, { id: "b", dependsOn: ["a"], task: "Use {{steps.a.result}}" }));
  });

  it("rejects a duplicate id", () => {
    assert.throws(() => validateWorkflowGraph(def({ id: "a" }, { id: "a" })), /Duplicate step id "a"/);
  });

  it("rejects an id outside [a-z0-9-]+", () => {
    assert.throws(() => validateWorkflowGraph(def({ id: "Bad_Id" })), /must match/);
  });

  it("rejects an unknown dependency", () => {
    assert.throws(() => validateWorkflowGraph(def({ id: "a", dependsOn: ["x"] })), /unknown step "x"/);
  });

  it("rejects a duplicate id in dependsOn", () => {
    assert.throws(
      () => validateWorkflowGraph(def({ id: "a" }, { id: "b", dependsOn: ["a", "a"] })),
      /lists "a" in dependsOn more than once/
    );
  });

  it("rejects a cycle", () => {
    assert.throws(
      () => validateWorkflowGraph(def({ id: "a", dependsOn: ["b"] }, { id: "b", dependsOn: ["a"] })),
      /cycle: a, b/
    );
  });

  it("rejects a placeholder whose step is not in dependsOn", () => {
    assert.throws(
      () => validateWorkflowGraph(def({ id: "a" }, { id: "b", task: "Use {{steps.a.result}}" })),
      /does not list "a" in dependsOn/
    );
  });

  it("rejects an empty or oversized workflow", () => {
    assert.throws(() => validateWorkflowGraph([]), /at least one/);
    const many = Array.from({ length: MAX_WORKFLOW_STEPS + 1 }, (_, i) => ({ id: `s${i}` }));
    assert.throws(() => validateWorkflowGraph(def(...many)), /at most 10/);
  });
});

describe("workflowStages", () => {
  it("groups steps into topological levels", () => {
    const stages = workflowStages(
      def(
        { id: "bugs" },
        { id: "perf" },
        { id: "verify", dependsOn: ["bugs", "perf"] },
        { id: "report", dependsOn: ["verify"] }
      )
    );
    assert.deepEqual(stages, [["bugs", "perf"], ["verify"], ["report"]]);
  });

  it("places a step one level past its deepest dependency", () => {
    const stages = workflowStages(
      def({ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c", dependsOn: ["a", "b"] })
    );
    assert.deepEqual(stages, [["a"], ["b"], ["c"]]);
  });
});

describe("renderStepTask", () => {
  const steps = [
    { id: "a", result: "found 2 bugs", reportPath: "/r/a.md" },
    { id: "b", result: undefined, reportPath: undefined }
  ];

  it("substitutes a finished step's result", () => {
    assert.equal(renderStepTask("Verify: {{steps.a.result}}", steps, 1000), "Verify: found 2 bugs");
    assert.equal(renderStepTask("{{ steps.a.result }}", steps, 1000), "found 2 bugs");
  });

  it("truncates a large result to a preview plus a pointer to its file", () => {
    const big = [{ id: "a", result: "line\n".repeat(100), reportPath: "/r/a.md" }];
    const out = renderStepTask("{{steps.a.result}}", big, 50);
    assert.match(out, /Full result at \/r\/a\.md/);
    assert.ok(out.length < 400);
  });

  it("splits the preview budget across dependencies so the inlined total stays capped", () => {
    const two = [
      { id: "a", result: "line\n".repeat(500), reportPath: "/r/a.md" },
      { id: "b", result: "line\n".repeat(500), reportPath: "/r/b.md" }
    ];
    const lines = (text: string) => text.split("\n").filter((l) => l === "line").length;
    const alone = renderStepTask("{{steps.a.result}}", two, 100, ["a"]);
    const split = renderStepTask("{{steps.a.result}} and more", two, 100, ["a", "b"]);
    assert.equal(lines(split), lines(alone), "two results together inline about one budget");
    assert.match(split, /Full result at \/r\/a\.md/);
    assert.match(split, /Result of step b:\n\[Showing/);
    assert.match(split, /Full result at \/r\/b\.md/);
    // Placeholders and appended results share the same split.
    const placed = renderStepTask("{{steps.a.result}} {{steps.b.result}}", two, 100, ["a", "b"]);
    assert.equal(lines(placed), lines(split));
  });

  it("leaves an unresolved placeholder alone", () => {
    assert.equal(renderStepTask("{{steps.b.result}}", steps, 1000), "{{steps.b.result}}");
  });

  it("appends a dependency's result when the task has no placeholder for it", () => {
    assert.equal(renderStepTask("Verify the findings.", steps, 1000, ["a"]), "Verify the findings.\n\nResult of step a:\nfound 2 bugs");
  });

  it("doesn't append a dependency already placed by placeholder", () => {
    assert.equal(renderStepTask("Verify: {{steps.a.result}}", steps, 1000, ["a"]), "Verify: found 2 bugs");
  });
});

describe("referencedStepIds", () => {
  it("lists each referenced id once", () => {
    assert.deepEqual(referencedStepIds("{{steps.a.result}} {{steps.b.result}} {{steps.a.result}}"), ["a", "b"]);
  });
});

describe("minion steps", () => {
  const step = (value: WorkflowStepDef) => value;
  const env = { maxResultPreviewBytes: 1_000, cwd: "/w", sessionId: "s1" };

  it("keeps a step's named minion in the captured definition (ticks replay it)", () => {
    const wf = newWorkflow(
      {
        title: "Review",
        context: "c",
        steps: [step({ id: "a", task: "Review", model: "", effort: "", minion: "code-reviewer" })]
      },
      env
    );
    assert.equal(wf.steps[0].minion, "code-reviewer");
    assert.equal(wf.steps[0].model, "");
  });

  it("shows the minion in the confirm row when the step's model comes from it", () => {
    const { lines } = formatWorkflowConfirm(
      {
        title: "T",
        context: "c",
        steps: [step({ id: "a", task: "Review the diff", model: "", effort: "", minion: "code-reviewer" })]
      },
      config,
      undefined,
      () => true
    );
    assert.match(plain(lines), /• a: Review the diff — minion code-reviewer · ≤ minion default timeout/);
  });

  it("shows the minion alongside an explicit model and effort", () => {
    const { lines } = formatWorkflowConfirm(
      {
        title: "T",
        context: "c",
        steps: [step({ id: "a", task: "Review the diff", model: "sonnet", effort: "high", minion: "code-reviewer" })]
      },
      config,
      undefined,
      () => true
    );
    assert.match(plain(lines), /• a: Review the diff — sonnet \(high\), minion code-reviewer · ≤ minion default timeout/);
  });
});

const plain = (lines: Array<Array<{ text: string }>>) =>
  lines.map((line) => line.map((seg) => seg.text).join("")).join("\n");

describe("formatWorkflowConfirm", () => {
  it("renders stages, per-step waits, and the budget total", () => {
    const { title, lines } = formatWorkflowConfirm(
      {
        title: "Review MR",
        context: "No prior context.",
        steps: def(
          { id: "bugs", task: "Find bugs in the auth changes", effort: "medium" },
          { id: "perf", task: "Find performance issues", effort: "high", maxBudgetUsd: 2 },
          { id: "verify", task: "Verify each finding: {{steps.bugs.result}}", model: "luna", effort: "low", dependsOn: ["bugs", "perf"] }
        )
      },
      config,
      undefined,
      () => true
    );
    assert.equal(title, "Review MR — 3 pi minions in 2 stages, budget cap $12.00");
    assert.equal(
      plain(lines),
      [
        "",
        "Stage 1 (start right away, in parallel)",
        "  • bugs: Find bugs in the auth changes — sonnet (medium) · ≤10m",
        "  • perf: Find performance issues — sonnet (high) · ≤10m",
        "Stage 2",
        "  • verify: Verify each finding: {{steps.bugs.result}} — luna (low) · ≤10m · starts when bugs, perf finish; uses its result",
        "",
        "Each minion works in the background in this workspace. A step that fails or reports its packet",
        "unworkable aborts the whole run and posts a summary; otherwise one summary posts when all",
        "finish. Cancel anytime with \"cancel the workflow\".",
        "",
        "Run this workflow?"
      ].join("\n")
    );
  });

  it("tags headings and waits muted and colors each step's model and effort", () => {
    const { lines } = formatWorkflowConfirm(
      {
        title: "T",
        context: "c",
        steps: def(
          { id: "a", task: "Do a", effort: "high" },
          { id: "b", task: "Do b {{steps.a.result}}", dependsOn: ["a"] }
        )
      },
      config
    );
    const find = (prefix: string) => lines.find((line) => line[0]?.text.startsWith(prefix))!;
    assert.equal(find("Stage 1")[0]!.style, "muted");
    const a = find("  • a:");
    assert.deepEqual(a[1], { text: "sonnet", style: "muted" });
    assert.deepEqual(a[2], { text: " (high)", style: "effort", effort: "high" });
    const b = find("  • b:");
    assert.equal(b[2]!.effort, "medium");
    assert.equal(b[4]!.style, "muted");
    assert.match(b[4]!.text, /starts when a finishes; uses its result/);
    assert.equal(find("Run this workflow?")[0]!.style, undefined);
  });
});

describe("budget display with unenforced adapters", () => {
  it("excludes minion-default budgets from the total and labels them", () => {
    const workflow = {
      title: "T",
      context: "c",
      steps: def({ id: "a", minion: "reviewer", model: "", effort: "high" }, { id: "b", maxBudgetUsd: 2 })
    };
    // The minion step's budget lives in its minion file, re-read each tick.
    assert.equal(workflowBudget(workflow, config, () => true), 2);
    const { title, lines } = formatWorkflowConfirm(workflow, config, undefined, () => true);
    assert.equal(title, "T — 2 pi minions in 1 stage, budget cap $2.00 + 1 minion-default budget step");
    assert.match(plain(lines), /• a: .*· ≤ minion default timeout/);
  });
  const steps = def({ id: "a", maxBudgetUsd: 2 }, { id: "b", model: "gpt-5" }, { id: "c", model: "gpt-5", maxBudgetUsd: 9 });
  const enforces = (model: string) => model !== "gpt-5";
  const workflow = { title: "T", context: "c", steps };

  it("sums only enforced caps and names the steps with none", () => {
    assert.equal(workflowBudget(workflow, config, enforces), 2);
    assert.deepEqual(unenforcedStepIds(workflow, enforces), ["b", "c"]);
  });

  it("marks those steps and the title in the confirm dialog", () => {
    const { title, lines } = formatWorkflowConfirm(workflow, config, undefined, enforces);
    assert.equal(title, "T — 3 pi minions in 1 stage, budget cap $2.00 + 2 steps with no cost ceiling");
    const text = plain(lines);
    assert.match(text, /• b: Task b — pi\/gpt-5 \(medium\) · ≤10m · no cost ceiling/);
    assert.doesNotMatch(text.split("\n").find((l) => l.includes("• a:"))!, /no cost ceiling/);
    const marker = lines.find((line) => line[0]?.text.startsWith("  • b:"))!.at(-1)!;
    assert.equal(marker.style, "muted");
  });

  it("says only 'no cost ceiling' when no step is enforced, and adds it to the schedule line", () => {
    const { title } = formatWorkflowConfirm({ title: "T", context: "c", steps: [steps[1]] }, config, undefined, enforces);
    assert.match(title, /1 stage, 1 step with no cost ceiling$/);
    const lines = formatWorkflowScheduleLines("0 9 * * *", null, 2, new Date(), 2);
    assert.equal(lines[1], "Budget cap $2.00 + 2 steps with no cost ceiling per run");
  });

  it("the default lookup follows the adapters' capabilities", () => {
    // claude enforces maxBudgetUsd; pi (gpt-*) does not.
    assert.deepEqual(unenforcedStepIds({ steps: def({ id: "a", model: "sonnet" }, { id: "b", model: "gpt-5" }) }), ["b"]);
  });
});

describe("withEffectiveLimits", () => {
  it("pins step ?? workflow ?? config caps into each step", () => {
    const pinned = withEffectiveLimits(
      { title: "T", context: "c", maxBudgetUsd: 3, steps: def({ id: "a" }, { id: "b", maxBudgetUsd: 1 }) },
      config
    );
    assert.deepEqual(pinned.steps.map((step) => step.maxBudgetUsd), [3, 1]);
    const noWorkflowCap = withEffectiveLimits({ title: "T", context: "c", steps: def({ id: "a" }) }, config);
    assert.equal(noWorkflowCap.steps[0].maxBudgetUsd, 5);
  });

  it("pins step ?? workflow ?? config timeouts into each step", () => {
    const pinned = withEffectiveLimits(
      { title: "T", context: "c", timeoutMs: 10, steps: def({ id: "a" }, { id: "b", timeoutMs: 2 }) },
      config
    );
    assert.deepEqual(pinned.steps.map((step) => step.timeoutMs), [10, 2]);
    const noWorkflowTimeout = withEffectiveLimits({ title: "T", context: "c", steps: def({ id: "a" }) }, config);
    assert.equal(noWorkflowTimeout.steps[0].timeoutMs, 600_000);
  });

  it("pins step ?? workflow ?? config maxTurns into each step, and null when all are omitted", () => {
    const pinned = withEffectiveLimits(
      { title: "T", context: "c", maxTurns: 7, steps: def({ id: "a" }, { id: "b", maxTurns: 2 }) },
      config
    );
    assert.deepEqual(pinned.steps.map((step) => step.maxTurns), [7, 2]);
    const uncapped = withEffectiveLimits({ title: "T", context: "c", steps: def({ id: "a" }) }, config);
    // Regression (F5): "no cap" is PINNED as null, not left undefined — an
    // undefined cap let a later tick pick up a config.maxTurns set afterwards.
    assert.equal(uncapped.maxTurns, null);
    assert.equal(uncapped.steps[0].maxTurns, null);
    // The config default is pinned too, like maxBudgetUsd and timeoutMs: a
    // schedule's later runs keep the cap the user approved.
    const fromConfig = withEffectiveLimits(
      { title: "T", context: "c", steps: def({ id: "a" }, { id: "b", maxTurns: 2 }) },
      { ...config, maxTurns: 9 }
    );
    assert.deepEqual(fromConfig.steps.map((step) => step.maxTurns), [9, 2]);
    const workflowBeatsConfig = withEffectiveLimits(
      { title: "T", context: "c", maxTurns: 7, steps: def({ id: "a" }) },
      { ...config, maxTurns: 9 }
    );
    assert.equal(workflowBeatsConfig.steps[0].maxTurns, 7);
  });

  it("pins only explicit limits for an minion step, so the tick's frontmatter merge wins over config", () => {
    const configDefaults = { maxBudgetUsd: 5, timeoutMs: 600_000, maxTurns: 9 };
    const pinned = withEffectiveLimits(
      {
        title: "T",
        context: "c",
        steps: def({ id: "a", minion: "reviewer", model: "", effort: "" })
      },
      configDefaults
    );
    // Config-only values stay undefined: the tick re-merges the minion file,
    // and frontmatter outranks the config default. The workflow-level pin must
    // not fall back to the config either (it would mask the same frontmatter).
    assert.equal(pinned.steps[0].maxBudgetUsd, undefined);
    assert.equal(pinned.steps[0].timeoutMs, undefined);
    assert.equal(pinned.steps[0].maxTurns, undefined);
    assert.equal(pinned.maxTurns, undefined);

    // Values the definition names explicitly stay pinned, minion step included.
    const explicit = withEffectiveLimits(
      {
        title: "T",
        context: "c",
        maxBudgetUsd: 3,
        timeoutMs: 30_000,
        maxTurns: 7,
        steps: def(
          { id: "a", minion: "reviewer", model: "", effort: "" },
          { id: "b", maxBudgetUsd: 1, timeoutMs: 2_000 }
        )
      },
      configDefaults
    );
    assert.deepEqual(
      explicit.steps.map((step) => [step.maxBudgetUsd, step.timeoutMs, step.maxTurns]),
      [
        [3, 30_000, 7],
        [1, 2_000, 7]
      ]
    );
    assert.equal(explicit.maxTurns, 7);
  });

  it("keeps the no-cap sentinel on non-minion steps of a mixed def", () => {
    // config has no maxTurns here, so the plain step pins the null sentinel —
    // which the runner must pass through as a value, not drop via `??`.
    const mixed = withEffectiveLimits(
      {
        title: "T",
        context: "c",
        steps: def({ id: "a", minion: "reviewer", model: "", effort: "" }, { id: "b" })
      },
      config
    );
    assert.equal(mixed.maxTurns, undefined, "def-level pin stays explicit-only with an minion step");
    assert.equal(mixed.steps[0].maxTurns, undefined, "minion step: frontmatter re-reads at tick");
    assert.equal(mixed.steps[1].maxTurns, null, "non-minion step keeps the null sentinel");
  });

  it("rejects an invalid workflow-level maxTurns even when every step overrides it", () => {
    // Regression (F3): only the RESOLVED cap was validated, so a step's own
    // maxTurns hid an invalid workflow-level value.
    for (const maxTurns of [0, 100_001]) {
      assert.throws(
        () =>
          withEffectiveLimits(
            { title: "T", context: "c", maxTurns, steps: def({ id: "a", maxTurns: 1 }, { id: "b", maxTurns: 1 }) },
            config
          ),
        /maxTurns must be a whole number from 1 to 100000/,
        `workflow maxTurns=${maxTurns} should be rejected despite the step overrides`
      );
      assert.throws(
        () => validateWorkflowMaxTurns({ maxTurns }),
        /maxTurns must be a whole number from 1 to 100000/,
        `workflow maxTurns=${maxTurns} should be rejected at validation`
      );
    }
    assert.doesNotThrow(() => validateWorkflowMaxTurns({ maxTurns: 5 }));
    assert.doesNotThrow(() => validateWorkflowMaxTurns({}));
  });

  it("rejects a step or workflow maxTurns outside 1..100000 at the store boundary", () => {
    for (const maxTurns of [0, -1, 100_001, 1.5]) {
      assert.throws(
        () => withEffectiveLimits({ title: "T", context: "c", steps: def({ id: "a", maxTurns }) }, config),
        /maxTurns must be a whole number from 1 to 100000/,
        `step maxTurns=${maxTurns} should be rejected`
      );
      assert.throws(
        () => withEffectiveLimits({ title: "T", context: "c", maxTurns, steps: def({ id: "a" }) }, config),
        /maxTurns must be a whole number from 1 to 100000/,
        `workflow maxTurns=${maxTurns} should be rejected`
      );
    }
  });

  it("shows each step's effective timeout as a compact duration in the confirm dialog", () => {
    const { lines } = formatWorkflowConfirm(
      { title: "T", context: "c", timeoutMs: 600_000, steps: def({ id: "a" }, { id: "b", timeoutMs: 60_000 }) },
      config
    );
    const text = plain(lines);
    assert.match(text, /• a: Task a — sonnet \(medium\) · ≤10m/);
    assert.match(text, /• b: Task b — sonnet \(medium\) · ≤1m/);
  });
});

describe("formatWorkflowConfirm step descriptions", () => {
  it("allows ~80 characters per step description", () => {
    const task = "List the three largest files in the repository and report their sizes in bytes please";
    const { lines } = formatWorkflowConfirm(
      { title: "T", context: "c", steps: [{ id: "a", task, model: "sonnet", effort: "medium" }] },
      { maxBudgetUsd: 5, timeoutMs: 600_000 }
    );
    assert.match(plain(lines), /• a: List the three largest files in the repository and report their sizes in bytes/);
    assert.ok(!plain(lines).includes("please"));
  });
});

describe("workflow step naming and picker rows", () => {
  it("joins workflow title and step id", () => {
    assert.equal(workflowStepTitle("Review MR", "bugs"), "Review MR › bugs");
  });

  it("lists the workflow row then each started step's job", () => {
    const wf = fakeWorkflow();
    wf.steps[0]!.status = "running";
    wf.steps[0]!.jobId = "job-a";
    wf.steps[0]!.model = "haiku";
    wf.steps[1]!.status = "done";
    wf.steps[1]!.jobId = "job-b";
    wf.steps[1]!.model = "sonnet";
    wf.steps.push({ id: "lint", task: "t", model: "haiku", effort: "low", dependsOn: [], status: "pending" });
    const rows = workflowPickerRows("wf1", wf);
    assert.deepEqual(rows, [
      { id: "wf1", label: formatWorkflowLabel(wf) },
      { id: "job-a", label: `  › ${wf.steps[0]!.id} - haiku (medium)` },
      { id: "job-b", label: `  › ✓ ${wf.steps[1]!.id} - sonnet (low)` }
    ]);
  });

  it("marks a failed step's job row", () => {
    const wf = fakeWorkflow();
    wf.steps[0]!.status = "failed";
    wf.steps[0]!.jobId = "job-x";
    wf.steps[0]!.model = "haiku";
    delete wf.steps[1]!.jobId;
    const rows = workflowPickerRows("wf1", wf);
    assert.deepEqual(rows, [
      { id: "wf1", label: formatWorkflowLabel(wf) },
      { id: "job-x", label: `  › ✗ ${wf.steps[0]!.id} - haiku (medium)` }
    ]);
  });

  it("names a minion-default step in picker rows and drops a nameless empty one", () => {
    const wf = fakeWorkflow();
    wf.steps[0]!.status = "running";
    wf.steps[0]!.jobId = "job-a";
    wf.steps[0]!.model = "";
    wf.steps[0]!.minion = "coder";
    wf.steps[1]!.status = "done";
    wf.steps[1]!.jobId = "job-b";
    wf.steps[1]!.model = "";
    delete wf.steps[1]!.minion;
    const rows = workflowPickerRows("wf1", wf);
    assert.deepEqual(rows, [
      { id: "wf1", label: formatWorkflowLabel(wf) },
      { id: "job-a", label: `  › ${wf.steps[0]!.id} - minion coder` },
      { id: "job-b", label: `  › ✓ ${wf.steps[1]!.id}` }
    ]);
  });
});

describe("workflowForJobId", () => {
  it("finds the workflow that owns a step's job", () => {
    const wf = fakeWorkflow();
    wf.steps[1]!.jobId = "job-b";
    const other = fakeWorkflow({ title: "Other", steps: [] });
    const map = new Map([
      ["wf1", other],
      ["wf2", wf]
    ]);
    assert.equal(workflowForJobId(map, "job-b"), wf);
  });

  it("returns undefined for an unknown job id", () => {
    const wf = fakeWorkflow();
    wf.steps[1]!.jobId = "job-b";
    assert.equal(workflowForJobId(new Map([["wf1", wf]]), "nope"), undefined);
    assert.equal(workflowForJobId(new Map(), "job-b"), undefined);
  });
});

describe("workflow status helpers", () => {
  it("derives status from steps", () => {
    assert.equal(workflowStatus(fakeWorkflow()), "running");
    assert.equal(workflowStatus(fakeWorkflow({ cancelled: true })), "cancelled");
    const allDone = fakeWorkflow();
    allDone.steps.forEach((s) => (s.status = "done"));
    assert.equal(workflowStatus(allDone), "done");
    allDone.steps[1].status = "skipped";
    assert.equal(workflowStatus(allDone), "failed");
  });

  it("formats the summary with one line per step and its reportPath", () => {
    const wf = fakeWorkflow();
    wf.steps[1].status = "failed";
    const text = formatWorkflowSummary(wf);
    assert.match(text, /workflow failed: Review MR/);
    assert.match(text, /1 done, 1 failed/);
    assert.match(text, /- bugs: done · sonnet \(medium\) · \[\/r\/bugs\.md\]\(file:\/\/\/r\/bugs\.md\)/);
    assert.match(text, /- verify: failed · luna \(low\)$/m);
  });

  it("adds token usage and cost to a step's line when it reported usage", () => {
    const wf = fakeWorkflow();
    wf.steps[1].status = "failed";
    wf.steps[0].tokenUsage = { input: 15_900, output: 3_700, cacheWrite: 0, cacheRead: 96_400 };
    wf.steps[0].totalCostUsd = 0.0049;
    const text = formatWorkflowSummary(wf);
    assert.ok(text.includes("- bugs: done · sonnet (medium) · ↑15.9K ↓3.7K →0.0K ←96.4K · \\$0.0049 · [/r/bugs.md](file:///r/bugs.md)"));
    assert.match(text, /- verify: failed · luna \(low\)$/m);
  });

  it("shows a pre-spawn failure reason inline and drops the reportPath note when no step has one", () => {
    const wf = fakeWorkflow();
    wf.steps[0].status = "failed";
    wf.steps[0].result = 'Unknown model "opencode-go/luna". Call help_pi_minion for the models usable here.';
    wf.steps[1].status = "skipped";
    delete wf.steps[0].reportPath;
    const text = formatWorkflowSummary(wf);
    assert.match(text, /- bugs: failed · sonnet \(medium\)\n {2}Unknown model "opencode-go\/luna"/);
    assert.match(text, /- verify: skipped · luna \(low\)$/m);
    assert.doesNotMatch(text, /Open a step's reportPath/);
  });

  it("names a minion-default step in the summary and drops a nameless empty segment", () => {
    const wf = fakeWorkflow();
    wf.steps[1].status = "failed";
    wf.steps[1].model = "";
    wf.steps[1].minion = "coder";
    assert.match(formatWorkflowSummary(wf), /- verify: failed · minion coder$/m);
    delete wf.steps[1].minion;
    assert.match(formatWorkflowSummary(wf), /- verify: failed$/m);
  });

  it("inlines a step's first non-empty result line as an indented TLDR, capped at 200 chars", () => {
    const wf = fakeWorkflow();
    wf.steps[0].result = "\n  Shipped the fix.  \nMore detail here.";
    const text = formatWorkflowSummary(wf);
    assert.ok(text.includes("- bugs: done · sonnet (medium) · [/r/bugs.md](file:///r/bugs.md)\n  Shipped the fix."));
    assert.match(
      text,
      /Open the reportPath of the step whose TLDR above isn't enough — that one file, not every report\./
    );

    wf.steps[0].result = "z".repeat(300);
    const capped = formatWorkflowSummary(wf);
    assert.ok(capped.includes(`\n  ${"z".repeat(200)}\n`));
    assert.ok(!capped.includes("z".repeat(201)));
  });

  it("formats the picker label with progress and running step ids", () => {
    assert.equal(formatWorkflowLabel(fakeWorkflow()), "⇉ Review MR · 1/2 steps · verify");
  });

  it("builds the widget status with current stage and resolved effort", () => {
    const status = workflowWidgetStatus(fakeWorkflow());
    assert.equal(status.stage, 2);
    assert.equal(status.stages, 2);
    assert.deepEqual(
      status.steps.map((s) => [s.id, s.status, s.effort, s.jobId]),
      [["bugs", "done", "medium", undefined], ["verify", "running", "low", "j2"]]
    );
  });

  it("keeps the requested model and carries a step's resolved model id once its job reports one", () => {
    const status = workflowWidgetStatus(fakeWorkflow(), (jobId) => (jobId === "j2" ? "gpt-6-luna" : undefined));
    assert.deepEqual(
      status.steps.map((s) => [s.id, s.model, s.resolvedModel]),
      [["bugs", "sonnet", undefined], ["verify", "luna", "gpt-6-luna"]]
    );
  });

  it("carries a finished step's frozen turn counts into the widget status", () => {
    const wf = fakeWorkflow();
    wf.steps[0].turns = { current: 4, max: 20 };
    assert.deepEqual(workflowWidgetStatus(wf).steps[0].turns, { current: 4, max: 20 });
    assert.equal(workflowWidgetStatus(wf).steps[1].turns, undefined);
  });

  it("carries a step's named minion into the widget status", () => {
    const wf = fakeWorkflow();
    wf.steps[0].minion = "reviewer";
    const status = workflowWidgetStatus(wf);
    assert.equal(status.steps[0].minion, "reviewer");
    assert.equal(status.steps[1].minion, undefined);
  });
});

describe("session ownership", () => {
  it("selects and resolves only the owning session's workflows", () => {
    const map = new Map([["a", { sessionId: "s1" }], ["b", { sessionId: "s2" }]]);
    assert.deepEqual(workflowIdsOwnedBySession(map, "s1"), ["a"]);
    assert.equal(resolveOwnedWorkflow(map, "a", "s1"), true);
    assert.equal(resolveOwnedWorkflow(map, "a", "s2"), false);
    assert.equal(resolveOwnedWorkflow(map, "missing", "s1"), false);
  });

  it("rehomes only the replaced session's workflows", () => {
    workflows.set("r1", fakeWorkflow({ sessionId: "old" }));
    workflows.set("r2", fakeWorkflow({ sessionId: "other" }));
    rehomeWorkflows("old", "new", "/new.jsonl");
    assert.equal(workflows.get("r1")!.sessionId, "new");
    assert.equal(workflows.get("r1")!.sessionFile, "/new.jsonl");
    assert.equal(workflows.get("r2")!.sessionId, "other");
    workflows.delete("r1");
    workflows.delete("r2");
  });
});

describe("scheduled workflow helpers", () => {
  it("terminalStepIds returns only steps nothing depends on", () => {
    const ids = terminalStepIds([
      { id: "a" },
      { id: "b" },
      { id: "c", dependsOn: ["a", "b"] },
      { id: "d" }
    ]);
    assert.deepEqual([...ids].sort(), ["c", "d"]);
  });

  it("isWorkflowRunning is true only for a known, unfinished workflow", () => {
    const map = new Map([["run", {}], ["over", { finishedAt: 1 }]]);
    assert.equal(isWorkflowRunning(map, "run"), true);
    assert.equal(isWorkflowRunning(map, "over"), false);
    assert.equal(isWorkflowRunning(map, "gone"), false);
    assert.equal(isWorkflowRunning(map, undefined), false);
  });

  it("confirm text includes the cron, next run, per-run budget and self-stop line", () => {
    const now = new Date(2026, 8, 30, 8, 0);
    const scheduleLines = formatWorkflowScheduleLines("0 9 * * 1-5", new Date(2026, 8, 30, 9, 0), 7.5, now);
    const { lines } = formatWorkflowConfirm(
      { title: "T", context: "c", steps: [{ id: "a", task: "Do a thing", model: "sonnet", effort: "medium" }] },
      { maxBudgetUsd: 5, timeoutMs: 600_000 },
      scheduleLines
    );
    assert.match(plain(lines), /Runs on "0 9 \* \* 1-5" — next run 09:00/);
    assert.match(plain(lines), /Budget cap \$7\.50 per run/);
    assert.match(plain(lines), /cancel_pi_minion_schedule/);
    assert.match(
      plain(lines),
      /A step that fails or reports its packet\s*unworkable aborts the whole run \(that summary starts a turn\); otherwise the tick posts one quiet\s*summary — unless the run self-stops the schedule or no step succeeded; either starts a turn/s
    );
    assert.match(plain(lines), /Schedule this workflow\?$/);
  });
});

describe("pruneWorkflows", () => {
  it("drops only workflows that finished before the cutoff", () => {
    const day = 24 * 60 * 60 * 1000;
    const base = { finishedAt: undefined } as unknown as MinionWorkflow;
    workflows.set("old", { ...base, finishedAt: Date.now() - 4 * day });
    workflows.set("recent", { ...base, finishedAt: Date.now() - day });
    workflows.set("running", { ...base });
    pruneWorkflows(3);
    assert.deepEqual([...workflows.keys()].filter((id) => ["old", "recent", "running"].includes(id)), ["recent", "running"]);
    for (const id of ["recent", "running"]) workflows.delete(id);
  });
});

describe("validateScheduledWorkflowGraph", () => {
  it("accepts exactly one final step", () => {
    validateScheduledWorkflowGraph(def({ id: "a" }, { id: "b" }, { id: "c", dependsOn: ["a", "b"] }));
  });
  it("rejects several final steps and names them", () => {
    assert.throws(
      () => validateScheduledWorkflowGraph(def({ id: "a" }, { id: "b" })),
      /exactly one final step.*got 2: a, b/
    );
  });
});

describe("formatWorkflowPlan", () => {
  it("lists each step's model/effort, what it waits for, and its task", () => {
    const plan = formatWorkflowPlan({
      title: "Review MR",
      context: "No prior context.",
      steps: [
        { id: "bugs", task: "Find bugs", model: "sonnet", effort: "medium", dependsOn: [], status: "pending" },
        { id: "verify", task: "Verify them", model: "luna", effort: "low", dependsOn: ["bugs"], status: "pending" }
      ]
    });
    assert.equal(
      plan,
      "Workflow: Review MR\n\nContext: No prior context.\n\n## bugs (sonnet (medium))\n\nFind bugs\n\n## verify (luna (low)) after bugs\n\nVerify them"
    );
  });

  it("omits missing effort, uses the adapter command, and names a minion when no model is set", () => {
    const plan = formatWorkflowPlan({
      title: "T",
      context: "c",
      steps: [
        { id: "a", task: "A", model: "gpt-5", effort: "", dependsOn: [], status: "pending" },
        { id: "b", task: "B", model: "", effort: "", minion: "reviewer", dependsOn: [], status: "pending" },
        { id: "c", task: "C", model: "", effort: "", dependsOn: [], status: "pending" }
      ]
    });
    assert.match(plan, /## a \(pi\/gpt-5\)/);
    assert.match(plan, /## b \(minion reviewer\)/);
    assert.match(plan, /^## c$/m);

    const wf = fakeWorkflow({
      steps: [
        { id: "a", task: "A", model: "gpt-5", effort: "", dependsOn: [], status: "done", jobId: "ja" },
        { id: "b", task: "B", model: "", effort: "", minion: "reviewer", dependsOn: [], status: "done", jobId: "jb" }
      ]
    });
    const summary = formatWorkflowSummary(wf);
    assert.match(summary, /- a: done · pi\/gpt-5$/m);
    assert.match(summary, /- b: done · minion reviewer/);
  });
});
