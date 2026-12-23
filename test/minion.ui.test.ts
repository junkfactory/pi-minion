import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  confirmWorkflow,
  createJobUI,
  jobDetailSpec,
  renderWorkflowConfirmBody,
  renderWorkflowConfirmLines,
  stepNavFor,
  type ModalState,
  type WorkflowConfirm,
  type WorkflowConfirmResult,
  type JobStatusUpdate, type WorkflowWidgetStatus } from "../src/minion.ui.js";
import { Viewport } from "../src/modal-shell.js";
import { setAdaptersForTest } from "../src/adapters/registry.js";
import { createClaudeAdapter } from "../src/adapters/claude.js";
import { createPiAdapter, setModelRegistry } from "../src/adapters/pi.js";
import { fakeConfig, fakeCtx, fakeModelRegistry, fakeTheme, fakeTui, type WidgetFactory } from "./fakes.js";

const permissive = fakeConfig({ models: { allowed: [], blocked: [] } });
setModelRegistry(fakeModelRegistry([{ id: "gpt-6-luna", provider: "opencode-go" }]));
setAdaptersForTest([createClaudeAdapter(permissive), createPiAdapter(permissive)]);

function job(overrides: Partial<JobStatusUpdate> = {}): JobStatusUpdate {
  return {
    title: "Explore the repo",
    model: "sonnet",
    effort: "medium",
    startedAt: Date.now(),
    previewLine: "Reading files...",
    ...overrides
  };
}

describe("widget", () => {
  it("renders a header + activity line per running job", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setJob("job1", job({ startedAt: Date.now() - 5000 }));

    assert.ok(state.widgetFactory, "setJob should register the widget");
    const component = state.widgetFactory!(fakeTui(), fakeTheme());
    const [root, ...lines] = component.render(80);

    assert.match(root!, /^π minions · 1 job$/);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /Explore the repo/);
    assert.match(lines[0], /claude\/sonnet \(medium\)/);
    assert.match(lines[0], /5s/);
    assert.match(lines[1], /Reading files/);
  });

  it("omits the token usage segment until a message_delta has been observed", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setJob("job1", job());

    const component = state.widgetFactory!(fakeTui(), fakeTheme());
    const [, ...lines] = component.render(80);

    assert.ok(!/[↑↓→←]/.test(lines[0]!), `expected no token usage arrows, got: ${lines[0]}`);
  });

  it("renders the input/output/cache-write/cache-read token breakdown once present", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setJob(
      "job1",
      job({
        tokenUsage: { input: 9600, output: 800, cacheWrite: 116_000, cacheRead: 1_331_500 }
      })
    );

    const component = state.widgetFactory!(fakeTui(), fakeTheme());
    const [, ...lines] = component.render(80);

    assert.match(lines[0]!, /↑9\.6K ↓0\.8K →116\.0K ←1331\.5K/);
  });

  it("caps output at maxWidgetLines and adds an overflow summary row", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any, { maxWidgetLines: 12 });
    for (let i = 1; i <= 10; i++) {
      jobUI.setJob(`job${i}`, job({ title: `Task ${i}` }));
    }
    const component = state.widgetFactory!(fakeTui(), fakeTheme());
    const lines = component.render(80);

    assert.ok(lines.length <= 12, `expected <=12 lines, got ${lines.length}`);
    assert.ok(lines.some((l) => /more running/.test(l)), "expected an overflow summary row");
  });

  it("removes the widget once the last job clears", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setJob("job1", job());
    jobUI.clearJob("job1");

    assert.equal(state.widgetRemoved, true);
  });

  it("recovers from a stale ctx (e.g. post-reload) once setCtx() supplies a working one", () => {
    const { ctx, state } = fakeCtx();
    let shouldThrow = true;
    const realSetWidget = ctx.ui.setWidget;
    ctx.ui.setWidget = ((key: string, content: WidgetFactory | undefined) => {
      if (shouldThrow) throw new Error("ctx is stale after session replacement or reload");
      return realSetWidget(key, content);
    }) as typeof realSetWidget;
    const jobUI = createJobUI(ctx as any);

    jobUI.setJob("job1", job());
    assert.equal(
      state.widgetFactory,
      undefined,
      "a stale-ctx registration attempt must not throw out of setJob, and must leave the guard unset"
    );

    shouldThrow = false;
    jobUI.setCtx(ctx as any);

    assert.ok(
      state.widgetFactory,
      "setCtx should re-register the widget immediately once ctx.ui.setWidget stops throwing"
    );
  });

  it("truncates each rendered line to the given visible width", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setJob("job1", job({ title: "A".repeat(200), previewLine: "B".repeat(200) }));
    const component = state.widgetFactory!(fakeTui(), fakeTheme());
    const lines = component.render(40);

    // truncateToWidth appends a trailing ANSI reset even on plain text, so
    // raw .length isn't the right check — visibleWidth() strips it first.
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 40, `line exceeded width 40: ${visibleWidth(line)}`);
    }
  });
});

describe("workflow widget", () => {
  function workflow(overrides: Partial<WorkflowWidgetStatus> = {}): WorkflowWidgetStatus {
    return {
      title: "Review MR",
      startedAt: Date.now() - 3000,
      stage: 2,
      stages: 2,
      steps: [
        { id: "bugs", status: "done", model: "sonnet", effort: "medium" },
        { id: "perf", status: "failed", model: "sonnet", effort: "medium" },
        { id: "verify", status: "running", model: "luna", effort: "low", jobId: "job1" },
        { id: "report", status: "pending", model: "luna", effort: "low" },
        { id: "extra", status: "skipped", model: "luna", effort: "low" }
      ],
      ...overrides
    };
  }

  it("nests steps under a workflow header and renders the running step's live row there", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setJob("job1", job({ title: "Verify", model: "luna", previewLine: "Reading auth.ts" }));
    jobUI.setJob("job2", job({ title: "Explore codebase" }));
    jobUI.setWorkflow("wf", workflow());

    const [root, ...lines] = state.widgetFactory!(fakeTui(), fakeTheme()).render(100);

    // The claimed step job isn't counted as a standalone job.
    assert.match(root!, /^π minions · 1 job · 1 workflow$/);
    assert.match(lines[0]!, /^├─ ⇉ Review MR · stage 2\/2 · 1\/5 done · 3s/);
    assert.match(lines[1]!, /^│ {2}├─ ✓ bugs claude\/sonnet \(medium\)/);
    assert.match(lines[2]!, /✗ perf/);
    assert.match(lines[3]!, /^│ {2}├─ \S+ verify pi\/luna \(low\).* · Reading auth\.ts/);
    assert.match(lines[4]!, /○ report/);
    assert.match(lines[5]!, /^│ {2}└─ – extra/);
    assert.match(lines[6]!, /^└─ \S+ Explore codebase/);
    assert.ok(!lines.some((l) => /Verify/.test(l)), "claimed job is not also a top-level row");
  });

  it("renders finished steps in the job-row format with frozen elapsed, and pending ones without elapsed", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    const wf = workflow();
    wf.steps[0] = {
      ...wf.steps[0],
      startedAt: 1_000,
      finishedAt: 13_000,
      tokenUsage: { input: 1_000, output: 2_000, cacheWrite: 0, cacheRead: 0 }
    };
    jobUI.setWorkflow("wf", wf);

    const [, ...lines] = state.widgetFactory!(fakeTui(), fakeTheme()).render(120);

    assert.match(lines[1]!, /✓ bugs claude\/sonnet \(medium\) · \S+.* · 12s$/);
    assert.match(lines[1]!, /2\.0K/);
    assert.match(lines[4]!, /○ report pi\/luna \(low\)$/);
  });

  it("shows the running job's resolved model id on its row, with the step's effort", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setJob("job1", job({ title: "Verify", model: "luna", resolvedModel: "gpt-6-luna", effort: "medium" }));
    jobUI.setWorkflow("wf", workflow());

    const [, ...lines] = state.widgetFactory!(fakeTui(), fakeTheme()).render(100);

    assert.match(lines[3]!, /verify opencode-go\/gpt-6-luna \(low\)/);
  });

  it("prefixes a named minion's step row with <minion>: <id> and keeps the live preview", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setJob("job1", job({ title: "Verify", model: "luna", previewLine: "Reading auth.ts" }));
    const wf = workflow();
    wf.steps[2] = { ...wf.steps[2], minion: "reviewer" };
    jobUI.setWorkflow("wf", wf);

    const [, ...lines] = state.widgetFactory!(fakeTui(), fakeTheme()).render(100);

    assert.match(lines[3]!, /├─ \S+ reviewer: verify pi\/luna \(low\).* · Reading auth\.ts/);
  });

  it("renders a minion-less step row with the bare id after the marker", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setWorkflow("wf", workflow());

    const [, ...lines] = state.widgetFactory!(fakeTui(), fakeTheme()).render(100);

    assert.match(lines[1]!, /├─ ✓ bugs claude\/sonnet \(medium\)/);
    assert.doesNotMatch(lines[1]!, /✓ [^ ]+: bugs/);
  });

  it("keeps the widget up until both jobs and workflows are cleared", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setWorkflow("wf", workflow());
    jobUI.setJob("job1", job());
    jobUI.clearJob("job1");
    assert.equal(state.widgetRemoved, false);
    jobUI.clearWorkflow("wf");
    assert.equal(state.widgetRemoved, true);
  });

  it("counts workflow lines toward the overflow cap", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any, { maxWidgetLines: 12 });
    jobUI.setWorkflow("wf", workflow());
    for (let i = 1; i <= 5; i++) jobUI.setJob(`x${i}`, job({ title: `Task ${i}` }));

    const lines = state.widgetFactory!(fakeTui(), fakeTheme()).render(100);

    assert.ok(lines.length <= 12, `expected <=12 lines, got ${lines.length}`);
    assert.match(lines.at(-1)!, /\+\d+ more running/);
  });
});

describe("turn counter", () => {
  const turns = (current: number, max?: number) => ({ current, ...(max !== undefined && { max }) });

  // Opens a modal, then routes the turn payload through setJob (the live path).
  function openedModal(payload?: { current: number; max?: number }) {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    void jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "" });
    if (payload) jobUI.setJob("modalJob", job({ turns: payload }));
    const component = state.customFactory!(fakeTui(40), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };
    return { jobUI, state, lines: component.render(80) };
  }

  it("shows a capped turn badge in the modal header as turn: N/max", () => {
    const { lines } = openedModal(turns(3, 20));
    assert.ok(lines.some((l) => l.includes("turn: 3/20")), lines.join("\n"));
  });

  it("shows an uncapped turn badge in the modal header as turn: N", () => {
    const { lines } = openedModal(turns(3));
    assert.ok(lines.some((l) => /turn: 3(?!\/)/.test(l)), lines.join("\n"));
  });

  it("shows no turn badge in the modal header when no turns payload has arrived", () => {
    const { lines } = openedModal();
    assert.ok(!lines.some((l) => /turn:/.test(l)), lines.join("\n"));
  });

  it("seeds the modal badge from the job registry when the modal opens late", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setJob("modalJob", job({ turns: turns(3, 20) }));
    void jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "" });
    const component = state.customFactory!(fakeTui(40), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };
    assert.ok(component.render(80).some((l) => l.includes("turn: 3/20")));
  });

  it("shows the capped and uncapped turn part on standalone widget rows", () => {
    const capped = fakeCtx();
    createJobUI(capped.ctx as any).setJob("job1", job({ turns: turns(3, 20) }));
    const [, cappedRow] = capped.state.widgetFactory!(fakeTui(), fakeTheme()).render(120);
    assert.match(cappedRow!, /3\/20 turns/);

    const uncapped = fakeCtx();
    createJobUI(uncapped.ctx as any).setJob("job1", job({ turns: turns(3) }));
    const [, uncappedRow] = uncapped.state.widgetFactory!(fakeTui(), fakeTheme()).render(120);
    assert.match(uncappedRow!, /\b3 turns/);
    assert.ok(!/3\/\d+ turns/.test(uncappedRow!));

    const single = fakeCtx();
    createJobUI(single.ctx as any).setJob("job1", job({ turns: turns(1) }));
    const [, singleRow] = single.state.widgetFactory!(fakeTui(), fakeTheme()).render(120);
    assert.match(singleRow!, /\b1 turn\b/);
    assert.ok(!/\b1 turns\b/.test(singleRow!), singleRow!);
  });

  it("shows the turn part on the live workflow step row and the finished step row", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setJob("job1", job({ title: "Verify", model: "luna", turns: turns(3, 20) }));
    const wf: WorkflowWidgetStatus = {
      title: "Review MR",
      startedAt: Date.now() - 3000,
      stage: 2,
      stages: 2,
      steps: [
        { id: "bugs", status: "done", model: "sonnet", effort: "medium", startedAt: 1_000, finishedAt: 13_000, turns: turns(4) },
        { id: "verify", status: "running", model: "luna", effort: "low", jobId: "job1" }
      ]
    };
    jobUI.setWorkflow("wf", wf);
    const [, , finishedRow, liveRow] = state.widgetFactory!(fakeTui(), fakeTheme()).render(160);
    assert.match(liveRow!, /verify pi\/luna \(low\).* · 3\/20 turns/);
    assert.match(finishedRow!, /bugs .* · 4 turns/);
  });

  it("routes a setJob turns payload into the open live modal", () => {
    const { jobUI, state } = openedModal(turns(2, 20));
    jobUI.setJob("modalJob", job({ turns: turns(3, 20) }));
    const component = state.customFactory!(fakeTui(40), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };
    assert.ok(component.render(80).some((l) => l.includes("turn: 3/20")));
  });

  it("mirrors a setJob turns payload into the active detail state, for that job id only", () => {
    const { ctx } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    const detail: ModalState = {
      jobId: "modalJob",
      title: "Detail",
      model: "opus",
      prompt: "",
      blocks: [],
      finished: false,
      requestRender: () => {}
    };
    jobUI.setActiveDetail(detail);
    jobUI.setJob("other", job({ turns: turns(9) }));
    assert.equal(detail.turns, undefined);
    jobUI.setJob("modalJob", job({ turns: turns(3, 20) }));
    assert.deepEqual(detail.turns, { current: 3, max: 20 });
  });

  it("stays undefined on the detail state when no turns payload has arrived", () => {
    const { ctx } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    const detail: ModalState = {
      jobId: "modalJob",
      title: "Detail",
      model: "opus",
      prompt: "",
      blocks: [],
      finished: false,
      requestRender: () => {}
    };
    jobUI.setActiveDetail(detail);
    jobUI.setJob("modalJob", job());
    assert.equal(detail.turns, undefined);
  });

  it("renders no turn counter on a standalone row or a finished step row when no turn has started", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setJob("job1", job());
    const [, row] = state.widgetFactory!(fakeTui(), fakeTheme()).render(120);
    assert.ok(!/turn/.test(row!), row);
  });

  it("renders nothing for a zero-turn payload on the row, the finished step row, or the modal header", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setJob("job1", job({ turns: turns(0, 20) }));
    jobUI.setWorkflow("wf", {
      title: "Review MR",
      startedAt: 1_000,
      stage: 1,
      stages: 1,
      steps: [{ id: "bugs", status: "done", model: "sonnet", effort: "medium", startedAt: 1_000, finishedAt: 13_000, turns: turns(0, 20) }]
    });
    const [, , stepRow, jobRow] = state.widgetFactory!(fakeTui(), fakeTheme()).render(160);
    assert.ok(!/turn/.test(stepRow!), stepRow);
    assert.ok(!/turn/.test(jobRow!), jobRow);

    const { lines } = openedModal(turns(0, 20));
    assert.ok(!lines.some((l) => /turn/.test(l)), lines.join("\n"));
  });
});

describe("pick()", () => {
  it("notifies and returns undefined when no jobs are running", async () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);

    const result = await jobUI.pick();

    assert.equal(result, undefined);
    assert.equal(state.notifications.length, 1);
    assert.match(state.notifications[0]!.msg, /No pi-minion jobs running or scheduled/);
  });

  it("lists extra rows after jobs and returns the chosen extra id", async () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setJob("job1", job({ title: "Running" }));

    state.selectReturn = "⏱ Nightly - haiku · next 09:00";
    const picked = await jobUI.pick([{ id: "sched1", label: "⏱ Nightly - haiku · next 09:00" }]);

    assert.deepEqual(state.selectOptions, ["Running - claude/sonnet (medium)", "⏱ Nightly - haiku · next 09:00"]);
    assert.equal(picked, "sched1");
  });

  it("hides jobs that an extra row already lists, keeping extra order", async () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setJob("job1", job({ title: "Step job" }));
    jobUI.setJob("job2", job({ title: "Standalone" }));

    state.selectReturn = "  › a - haiku";
    const picked = await jobUI.pick([
      { id: "wf", label: "⛓ Flow" },
      { id: "job1", label: "  › a - haiku" }
    ]);

    assert.deepEqual(state.selectOptions, ["Standalone - claude/sonnet (medium)", "⛓ Flow", "  › a - haiku"]);
    assert.equal(picked, "job1");
  });

  it("shows extra rows even when no jobs are running", async () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);

    state.selectReturn = "⏱ Nightly - haiku · next 09:00";
    const picked = await jobUI.pick([{ id: "sched1", label: "⏱ Nightly - haiku · next 09:00" }]);

    assert.equal(picked, "sched1");
    assert.equal(state.notifications.length, 0);
  });

  it("disambiguates identical 'title - model' labels so the right id comes back", async () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setJob("dupA", job({ title: "Same Title" }));
    jobUI.setJob("dupB", job({ title: "Same Title" }));

    state.selectReturn = "Same Title - claude/sonnet (medium) #2";
    const picked = await jobUI.pick();

    assert.deepEqual(state.selectOptions, ["Same Title - claude/sonnet (medium)", "Same Title - claude/sonnet (medium) #2"]);
    assert.equal(picked, "dupB");
  });

  it("returns the sole id unambiguously when there is no collision", async () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.setJob("only", job({ title: "Unique" }));

    state.selectReturn = "Unique - claude/sonnet (medium)";
    const picked = await jobUI.pick();

    assert.equal(picked, "only");
  });
});

describe("modal", () => {
  it("renders a bordered box with header, body, and footer", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "",
      text: "line1\nline2\nline3" });

    const component = state.customFactory!(fakeTui(40), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
      handleInput(data: string): void;
      dispose(): void;
    };
    const lines = component.render(60);

    assert.ok(lines[0]!.startsWith("╭"), "first line should be the top border");
    assert.ok(lines.at(-1)!.startsWith("╰"), "last line should be the bottom border");
    assert.ok(lines.some((l) => l.includes("Modal Job") && l.includes("opus")));
    assert.ok(lines.some((l) => l.includes("line1")));
    assert.ok(lines.some((l) => l.includes("scroll")), "expected the footer hint");
  });

  it("shows the prompt above a muted horizontal rule, separate from the streamed response", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", {
      title: "Modal Job",
      model: "opus",
      prompt: "Investigate the flaky login test",
      text: "Looking into it now"
    });

    const component = state.customFactory!(fakeTui(40), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };
    const lines = component.render(60);

    const promptIndex = lines.findIndex((l) => l.includes("Investigate the flaky login test"));
    const separatorIndex = lines.findIndex(
      (l, i) => i > promptIndex && /^│\s*─{5,}/.test(l)
    );
    const responseIndex = lines.findIndex((l) => l.includes("Looking into it now"));

    assert.ok(promptIndex >= 0, "expected the prompt to be rendered");
    assert.ok(separatorIndex > promptIndex, "expected the separator after the prompt");
    assert.ok(responseIndex > separatorIndex, "expected the streamed response after the separator");
  });

  it("renders a horizontal divider right after the title - model header", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "",
      text: "line1" });

    const component = state.customFactory!(fakeTui(40), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };
    const lines = component.render(60);

    const headerIndex = lines.findIndex((l) => l.includes("Modal Job") && l.includes("opus"));
    assert.ok(headerIndex >= 0, "expected a header line");
    assert.ok(lines[headerIndex + 1]!.startsWith("├"), "expected a divider line after the header");
    assert.ok(lines[headerIndex + 1]!.trimEnd().endsWith("┤"), "expected the divider to close with ┤");
  });

  it("shows the formatted model and effort in the header, right-aligned alongside the title", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "",
      text: "hi", effort: "high" });

    const component = state.customFactory!(fakeTui(40), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };
    const headerLine = component.render(60).find((l) => l.includes("Modal Job"));

    assert.match(headerLine!, /claude\/opus \(high\)/);
    assert.ok(!/thinking:|off/.test(headerLine!));
    const titleIndex = headerLine!.indexOf("Modal Job");
    assert.ok(titleIndex < headerLine!.indexOf("claude/opus"));
  });

  it("colors the border by the minion job's own resolved effort, defaulting to off when unset", () => {
    const levelsSeen: string[] = [];
    const spyTheme = {
      fg: (_color: string, text: string) => text,
      bold: (text: string) => text,
      getThinkingBorderColor: (level: string) => {
        levelsSeen.push(level);
        return (text: string) => text;
      }
    };

    const { ctx, state } = fakeCtx(spyTheme);
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "",
      text: "hi", effort: "high" });
    const component = state.customFactory!(fakeTui(40), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };
    component.render(60);

    assert.deepEqual(levelsSeen, ["high"]);

    jobUI.openModal("noEffortJob", { title: "No Effort Job", model: "opus", prompt: "",
      text: "hi" });
    levelsSeen.length = 0;
    const component2 = state.customFactory!(fakeTui(40), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };
    component2.render(60);

    assert.deepEqual(levelsSeen, ["off"]);
  });

  it("sizes its line budget from the terminal rows (rows*0.7, minus 4 chrome lines)", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    const longText = Array.from({ length: 200 }, (_, i) => `output line ${i}`).join("\n");
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "",
      text: longText });

    const component = state.customFactory!(fakeTui(40), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };
    const lines = component.render(60);

    // 40 rows * 0.7 height ratio = 28; the component's own chrome (top/header/footer/bottom) is 4 lines.
    assert.equal(lines.length, 28);
  });

  it("feeds appendModalText into the currently open modal only", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "",
      text: "start" });
    const component = state.customFactory!(fakeTui(), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };

    jobUI.appendModalText("someOtherJob", " ignored");
    jobUI.appendModalText("modalJob", " appended");

    const rendered = component.render(60).join("\n");
    assert.match(rendered, /start appended/);
    assert.doesNotMatch(rendered, /ignored/);
  });

  it("shows a finished marker once finishModalJob is called for the open job", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "",
      text: "hi" });
    const component = state.customFactory!(fakeTui(), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };

    jobUI.finishModalJob("modalJob");

    assert.ok(component.render(60).some((l) => l.includes("finished")));
  });

  it("shows a finished marker when openModal is constructed with finished: true", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "",
      text: "hi", finished: true });
    const component = state.customFactory!(fakeTui(), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };

    assert.ok(component.render(60).some((l) => l.includes("finished")));
  });

  it("distinguishes Escape from an Up-arrow sequence and only closes on Escape", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "",
      text: "l1\nl2\nl3" });

    let doneResult: unknown = "not called";
    const component = state.customFactory!(fakeTui(), fakeTheme(), {}, (result) => {
      doneResult = result;
    }) as { handleInput(data: string): void };

    component.handleInput("\x1b[A"); // Up arrow
    assert.equal(doneResult, "not called", "an arrow key should not close the modal");

    component.handleInput("\x1b"); // plain Escape
    assert.equal(doneResult, undefined, "Escape should call done(undefined)");
  });

  it("replaces the header's model alias once setModalModel reports the real id", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "" });
    const component = state.customFactory!(fakeTui(), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };

    jobUI.setModalModel("otherJob", "claude-sonnet-5");
    assert.ok(component.render(80)[1]!.includes("opus"));

    jobUI.setModalModel("modalJob", "claude-opus-5-5");
    assert.ok(component.render(80)[1]!.includes("claude-opus-5-5"));
  });

  it("pages up and down by the visible body height on shift+up/shift+down", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "",
      text: Array.from({ length: 20 }, (_, i) => `line${i}`).join("\n") });

    let doneResult: unknown = "not called";
    const component = state.customFactory!(fakeTui(12), fakeTheme(), {}, (result) => {
      doneResult = result;
    }) as { render(width: number): string[]; handleInput(data: string): void };

    // fakeTui(12) -> 8 modal rows - 6 chrome = 2 body rows; auto-scrolled to the bottom.
    const body = () => component.render(60).slice(3, 5).join("\n");
    assert.match(body(), /line18[\s\S]*line19/);

    component.handleInput("\x1b[1;2A"); // shift+up
    assert.equal(doneResult, "not called");
    assert.match(body(), /line16[\s\S]*line17/);

    component.handleInput("\x1b[1;2B"); // shift+down
    assert.match(body(), /line18[\s\S]*line19/);
  });

  it("renders a running tool call with its truncated args snippet", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "" });
    const component = state.customFactory!(fakeTui(), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };

    jobUI.startModalToolCall("modalJob", "call-1", "search_web");
    jobUI.updateModalToolCallArgs("modalJob", "call-1", { query: "GitLab AST_ENABLE_MR_PIPELINES" });

    const rendered = component.render(60).join("\n");
    assert.match(rendered, /search_web/);
    assert.match(rendered, /GitLab AST_ENABLE_MR_PIPELINES/);
    assert.match(rendered, /running…/);
  });

  it("renders a finished tool call with duration, status, and output snippet", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "" });
    const component = state.customFactory!(fakeTui(), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };

    jobUI.startModalToolCall("modalJob", "call-1", "view_file");
    jobUI.updateModalToolCallArgs("modalJob", "call-1", { AbsolutePath: "/tmp/SKILL.md" });
    jobUI.finishModalToolCall("modalJob", "call-1", {
      durationMs: 4379,
      output: "56 lines, 3023 bytes",
      isError: false
    });

    const rendered = component.render(60).join("\n");
    assert.match(rendered, /view_file/);
    assert.match(rendered, /4\.4s/);
    assert.match(rendered, /56 lines, 3023 bytes/);
    assert.doesNotMatch(rendered, /running…/);
  });

  it("marks a failed tool call distinctly from a successful one", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "" });
    const component = state.customFactory!(fakeTui(), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };

    jobUI.startModalToolCall("modalJob", "call-1", "read_url_content");
    jobUI.finishModalToolCall("modalJob", "call-1", { isError: true, output: "403 Forbidden" });

    const rendered = component.render(60).join("\n");
    assert.match(rendered, /✗/);
    assert.doesNotMatch(rendered, /✓/);
  });

  it("interleaves tool-call rows with surrounding text in the order they were emitted", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "" });
    const component = state.customFactory!(fakeTui(), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };

    jobUI.appendModalText("modalJob", "Before");
    jobUI.startModalTextBlock("modalJob");
    jobUI.startModalToolCall("modalJob", "call-1", "Bash");
    jobUI.finishModalToolCall("modalJob", "call-1", { isError: false });
    jobUI.startModalTextBlock("modalJob");
    jobUI.appendModalText("modalJob", "After");

    const lines = component.render(60);
    const beforeIndex = lines.findIndex((l) => l.includes("Before"));
    const toolIndex = lines.findIndex((l) => l.includes("Bash"));
    const afterIndex = lines.findIndex((l) => l.includes("After"));

    assert.ok(beforeIndex >= 0 && toolIndex > beforeIndex && afterIndex > toolIndex);
  });

  it("ignores tool-call mutators targeting a job with no open modal, or an untracked call id", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "" });
    const component = state.customFactory!(fakeTui(), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
    };

    jobUI.startModalToolCall("someOtherJob", "call-1", "Bash");
    jobUI.updateModalToolCallArgs("modalJob", "unknown-call", { x: 1 });
    jobUI.finishModalToolCall("modalJob", "unknown-call", { isError: false });

    assert.doesNotMatch(component.render(60).join("\n"), /Bash/);
  });

  it("dispose() clears the active-modal reference (finishModalJob becomes a no-op after)", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "",
      text: "hi" });
    const component = state.customFactory!(fakeTui(), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
      dispose(): void;
    };

    component.dispose();
    jobUI.finishModalJob("modalJob"); // should be a no-op now — nothing to assert but "must not throw"

    assert.ok(component.render(60).every((l) => !l.includes("finished")));
  });

  it("re-arms tail-following once scrolled back to the bottom", () => {
    const { ctx, state } = fakeCtx();
    const jobUI = createJobUI(ctx as any);
    jobUI.openModal("modalJob", { title: "Modal Job", model: "opus", prompt: "",
      text: Array.from({ length: 6 }, (_, i) => `row${i}`).join("\n") });

    const component = state.customFactory!(fakeTui(12), fakeTheme(), {}, () => {}) as {
      render(width: number): string[];
      handleInput(data: string): void;
    };
    // fakeTui(12) -> 8 modal rows - 6 chrome = 2 body rows; following the tail.
    const body = () => component.render(60).slice(3, 5).join("\n");
    assert.match(body(), /row4[\s\S]*row5/);

    component.handleInput("\x1b[A"); // up: disarm tail-following
    assert.match(body(), /row3[\s\S]*row4/);

    jobUI.appendModalText("modalJob", "more text that adds lines");
    const afterAppend = body();
    assert.match(afterAppend, /row3[\s\S]*row4/, "scroll offset should be preserved, not pinned to the tail");
    assert.doesNotMatch(afterAppend, /more text/, "the appended tail must stay off-screen while following is disarmed");

    component.handleInput("\x1b[1;2B"); // shift+down: back to the bottom, re-arming
    assert.match(body(), /row5/);

    jobUI.appendModalText("modalJob", "\neven more lines arrive");
    const afterSecondAppend = body();
    assert.match(afterSecondAppend, /even more lines arrive/, "should follow the tail again after re-arming");
    assert.doesNotMatch(afterSecondAppend, /row3/);
  });
});

describe("workflow confirm overlay", () => {
  const confirm: WorkflowConfirm = {
    title: "Review MR",
    lines: [
      [],
      [{ text: "Stage 1", style: "muted" }],
      [
        { text: "  • a: " + "word ".repeat(40) + "— " },
        { text: "sonnet, high effort", style: "effort", effort: "high" }
      ],
      [{ text: "Run this workflow?" }]
    ]
  };
  const styledTheme = {
    fg: (color: string, text: string) => `<${color}>${text}</>`,
    bold: (text: string) => `[${text}]`,
    getThinkingBorderColor: (level: string) => (text: string) => `<think:${level}>${text}</>`
  };

  function openWith(
    theme: ReturnType<typeof fakeTheme>,
    opts?: { autoApproveSeconds?: number },
    rows = 40
  ) {
    const { ctx, state } = fakeCtx(theme as any);
    const pending = confirmWorkflow(ctx as any, confirm, opts);
    const results: WorkflowConfirmResult[] = [];
    const component = state.customFactory!(fakeTui(rows), theme, {}, (r) => {
      results.push(r as WorkflowConfirmResult);
      // Real pi resolves the custom() promise from the factory's done callback;
      // fakeCtx leaves that to the test, so bridge it to observe the promise.
      state.customResolve?.(r);
    }) as {
      render(width: number): string[];
      handleInput(data: string): void;
    };
    return { component, results, pending };
  }

  function open(rows = 40, opts?: { autoApproveSeconds?: number }) {
    const { component, results } = openWith(fakeTheme(), opts, rows);
    return { component, results };
  }

  // Let the modal's promise chain settle after a mocked timer tick.
  const flush = () => new Promise((r) => setImmediate(r));

  it("styles only the title accent+bold; headings muted, effort colored", () => {
    const lines = renderWorkflowConfirmBody(styledTheme as any, confirm, 200);
    assert.equal(lines[0], "<accent>[Review MR]</>");
    assert.ok(lines.includes("<muted>Stage 1</>"));
    assert.ok(lines.some((l) => l.endsWith("<think:high>sonnet, high effort</>")));
    assert.ok(lines.includes("Run this workflow?"));
    assert.equal(lines.filter((l) => l.includes("<accent>")).length, 1);
  });

  it("wraps long lines within the overlay width", () => {
    const body = renderWorkflowConfirmBody(fakeTheme() as any, confirm, 40);
    assert.ok(body.length > 5);
    for (const line of body) assert.ok(visibleWidth(line) <= 40, line);
    const { component } = open();
    for (const line of component.render(50)) assert.equal(visibleWidth(line), 50);
  });

  it("hangs wrapped step lines under the text after the bullet", () => {
    const rows = renderWorkflowConfirmLines(
      fakeTheme() as any,
      [[{ text: "  • step: one two three four five six seven eight nine ten" }]],
      24
    );
    assert.ok(rows.length > 1);
    assert.match(rows[0], /^ {2}• step:/);
    for (const row of rows.slice(1)) assert.match(row, /^ {4}\S/, row);
    for (const row of rows) assert.ok(visibleWidth(row) <= 24, row);
  });

  const YES = { approved: true };
  const NO = { approved: false };

  it("defaults to No: enter on the initial selection declines", () => {
    const { component, results } = open();
    assert.match(component.render(60).join("\n"), /→ No/);
    component.handleInput("\r");
    assert.deepEqual(results, [NO]);
  });

  it("up then enter approves; down returns to No", () => {
    const a = open();
    a.component.handleInput("\x1b[A");
    assert.match(a.component.render(60).join("\n"), /→ Yes/);
    a.component.handleInput("\r");
    assert.deepEqual(a.results, [YES]);
    const b = open();
    b.component.handleInput("\x1b[A");
    b.component.handleInput("j"); // j/k navigate on Yes
    assert.match(b.component.render(60).join("\n"), /→ No/);
    b.component.handleInput("\n");
    assert.deepEqual(b.results, [NO]);
  });

  it("types a reason on No and returns it on enter", () => {
    const { component, results } = open();
    assert.match(component.render(60).join("\n"), /→ No · reason:/);
    for (const ch of " too pricey, use haiku ") component.handleInput(ch);
    assert.match(component.render(60).join("\n"), /too pricey, use haiku/);
    component.handleInput("\r");
    assert.deepEqual(results, [{ approved: false, message: "too pricey, use haiku" }]);
  });

  it("returns no message for a blank reason", () => {
    const { component, results } = open();
    for (const ch of "   ") component.handleInput(ch);
    component.handleInput("\r");
    assert.deepEqual(results, [NO]);
  });

  it("shows the reason input only while No is selected", () => {
    const { component } = open();
    component.handleInput("\x1b[A");
    assert.doesNotMatch(component.render(60).join("\n"), /→ No · reason:/);
  });

  it("escape and ctrl+c decline without a reason; keys on Yes do nothing", () => {
    const a = open();
    a.component.handleInput("x");
    assert.deepEqual(a.results, []);
    a.component.handleInput("\x1b");
    assert.deepEqual(a.results, [NO]);
    const c = open();
    c.component.handleInput("\x1b[A");
    c.component.handleInput("x");
    c.component.handleInput("\x1b[B");
    assert.doesNotMatch(c.component.render(60).join("\n"), /\bx\b/);
    const b = open();
    b.component.handleInput("\x03");
    assert.deepEqual(b.results, [NO]);
  });

  const tall: WorkflowConfirm = {
    title: "Big plan",
    lines: Array.from({ length: 30 }, (_, i) => [{ text: `line ${i}` }])
  };

  function openTall(rows = 20) {
    const { ctx, state } = fakeCtx();
    void confirmWorkflow(ctx as any, tall);
    const results: WorkflowConfirmResult[] = [];
    const component = state.customFactory!(fakeTui(rows), fakeTheme(), {}, (r) => results.push(r as WorkflowConfirmResult)) as {
      render(width: number): string[];
      handleInput(data: string): void;
    };
    return { component, results };
  }
  const text = (c: { render(width: number): string[] }) => c.render(60).join("\n");

  it("shows no indicators or scroll hint when the body fits", () => {
    const out = text(open().component);
    assert.doesNotMatch(out, /more/);
    assert.doesNotMatch(out, /shift/);
  });

  it("shows a down indicator, scroll hint, title and options when overflowing", () => {
    const out = text(openTall().component);
    assert.match(out, /Big plan/);
    assert.doesNotMatch(out, /↑ \d+ more/);
    assert.match(out, /↓ \d+ more/);
    assert.match(out, /shift\+↑↓ scroll/);
    assert.match(out, /→ No/);
    assert.doesNotMatch(out, /line 29/);
  });

  it("pages with shift+↑/↓ like the detail modal, and with pageUp/pageDown, clamping at both ends", () => {
    const { component } = openTall();
    component.render(60);
    component.handleInput("\x1b[1;2B"); // shift+down
    let out = text(component);
    const paged = /↑ (\d+) more/.exec(out)?.[1];
    assert.ok(paged && Number(paged) > 1, "expected shift+down to scroll a full page");
    assert.doesNotMatch(out, /line 0\b/);
    component.handleInput("\x1b[1;2A"); // shift+up back to the top
    component.handleInput("\x1b[6~"); // pageDown moves the same page
    assert.match(text(component), new RegExp(`↑ ${paged} more`));
    component.render(60);
    for (let i = 0; i < 10; i++) component.handleInput("\x1b[6~");
    out = text(component);
    assert.match(out, /line 29/);
    assert.doesNotMatch(out, /↓ \d+ more/);
    for (let i = 0; i < 10; i++) component.handleInput("\x1b[5~"); // pageUp
    out = text(component);
    assert.match(out, /line 0\b/);
    assert.doesNotMatch(out, /↑ \d+ more/);
    component.handleInput("\x1b[1;2A"); // shift+up at top stays clamped
    assert.doesNotMatch(text(component), /↑ \d+ more/);
  });

  it("keeps Yes/No keys working without scrolling to the end", () => {
    const a = openTall();
    a.component.handleInput("\x1b[A");
    assert.match(text(a.component), /→ Yes/);
    a.component.handleInput("\r");
    assert.deepEqual(a.results, [YES]);
    const b = openTall();
    b.component.handleInput("\r");
    assert.deepEqual(b.results, [NO]);
  });

  it("declines when the ctx is stale", async () => {
    const ctx = {
      ui: {
        theme: fakeTheme(),
        custom: () => {
          throw new Error("stale");
        }
      }
    };
    assert.deepEqual(await confirmWorkflow(ctx as any, confirm), NO);
  });

  it("auto-approves when the countdown elapses", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { component, results, pending } = openWith(fakeTheme(), { autoApproveSeconds: 3 });
    assert.match(component.render(60).join("\n"), /auto-approves in 3s/);
    for (let i = 0; i < 3; i++) {
      t.mock.timers.tick(1000);
      await flush();
    }
    assert.deepEqual(await pending, YES);
    assert.deepEqual(results, [YES]);
  });

  it("any keypress cancels the countdown and falls back to No; enter still resolves", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { component, results } = openWith(fakeTheme(), { autoApproveSeconds: 3 });
    component.handleInput("x"); // claimed on Yes, but still cancels the countdown
    const out = component.render(60).join("\n");
    assert.doesNotMatch(out, /auto-approves/);
    assert.match(out, /→ No/);
    assert.match(out, /  Yes/); // unselected again: a stray key must not arm enter
    for (let i = 0; i < 5; i++) {
      t.mock.timers.tick(1000);
      await flush();
    }
    assert.deepEqual(results, [], "a cancelled countdown must not settle the modal");
    component.handleInput("\r");
    // "x" was aimed at the reason field (the dialog fell back to No), so
    // enter declines with it — not silently as a bare No.
    assert.deepEqual(results, [{ approved: false, message: "x" }]);
  });

  it("keeps the first character of a reason typed during the countdown", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { component, results } = openWith(fakeTheme(), { autoApproveSeconds: 10 });
    for (const ch of "too pricey") component.handleInput(ch);
    assert.doesNotMatch(component.render(60).join("\n"), /auto-approves/);
    component.handleInput("\r");
    assert.deepEqual(results, [{ approved: false, message: "too pricey" }]);
  });

  it("keeps a leading j/k of a reason typed during the countdown", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    for (const [reason, label] of [
      ["just kidding", "j"],
      ["keep going", "k"]
    ] as const) {
      const { component, results } = openWith(fakeTheme(), { autoApproveSeconds: 10 });
      for (const ch of reason) component.handleInput(ch);
      component.handleInput("\r");
      assert.deepEqual(results, [{ approved: false, message: reason }], label);
    }
  });

  it("overlay teardown (dispose) suppresses auto-approve", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { component, results } = openWith(fakeTheme(), { autoApproveSeconds: 3 });
    (component as any).dispose?.(); // pi's resetExtensionUI path: no done(), promise left pending
    for (let i = 0; i < 5; i++) {
      t.mock.timers.tick(1000);
      await flush();
    }
    assert.deepEqual(results, [], "a torn-down dialog must never auto-approve");
  });

  it("colors the countdown hint by remaining time, beside Yes", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const theme = styledTheme as ReturnType<typeof fakeTheme>;
    const { component } = openWith(theme, { autoApproveSeconds: 10 });
    const yesRow = () => component.render(120).find((l) => l.includes("Yes"))!;
    assert.match(yesRow(), /<accent>→ Yes<\/>/);
    assert.ok(yesRow().includes("<muted>auto-approves in 10s</>"), yesRow());
    assert.doesNotMatch(component.render(120).join("\n"), /<error>auto-approves/);
    for (let i = 0; i < 5; i++) {
      t.mock.timers.tick(1000);
      await flush();
    }
    assert.ok(yesRow().includes("<error>auto-approves in 5s</>"), yesRow());
    assert.doesNotMatch(component.render(120).join("\n"), /<muted>auto-approves/);
  });

  it("starts on No with no countdown without opts; ticks do nothing", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { component, results } = openWith(fakeTheme());
    const out = component.render(60).join("\n");
    assert.match(out, /→ No/);
    assert.doesNotMatch(out, /auto-approves/);
    for (let i = 0; i < 5; i++) {
      t.mock.timers.tick(1000);
      await flush();
    }
    assert.deepEqual(results, []);
    component.handleInput("\r");
    assert.deepEqual(results, [NO]);
  });

  it("settles once when enter races the countdown", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { component, results } = openWith(fakeTheme(), { autoApproveSeconds: 3 });
    component.handleInput("\r"); // Yes is preselected while counting
    for (let i = 0; i < 5; i++) {
      t.mock.timers.tick(1000);
      await flush();
    }
    assert.deepEqual(results, [YES]);
  });

  it("approves only for an approved result and passes a reason through", async () => {
    const cases = [
      [YES, YES],
      [NO, NO],
      [{ approved: false, message: "why" }, { approved: false, message: "why" }],
      [undefined, NO]
    ] as const;
    for (const [value, expected] of cases) {
      const ctx = { ui: { theme: fakeTheme(), custom: async () => value } };
      assert.deepEqual(await confirmWorkflow(ctx as any, confirm), expected);
    }
  });
});

describe("Viewport reset", () => {
  it("re-arms tail-following after a content swap", () => {
    const viewport = new Viewport();
    const bodyRows = 10;
    const total = 100;

    // Scrolling up disarms following, so a plain re-render keeps the reader's place.
    viewport.pageBy(-1, bodyRows, total);
    assert.equal(viewport.resolveText(total, bodyRows), 0);

    viewport.reset();
    assert.equal(viewport.resolveText(total, bodyRows), total - bodyRows);
  });

  it("clears a line-scroll offset", () => {
    const viewport = new Viewport();
    const bodyRows = 10;
    const total = 100;

    viewport.resolveText(total, bodyRows);
    viewport.lineBy(-1, bodyRows, total);
    assert.equal(viewport.offset, total - bodyRows - 1);

    viewport.reset();
    assert.equal(viewport.offset, 0);
  });
});

describe("stepNavFor", () => {
  const workflowSteps = [
    { id: "plan", jobId: "job1", model: "sonnet" },
    { id: "build", jobId: "job2", minion: "implementer" },
    { id: "review", jobId: "job3" }
  ];

  it("builds nav over the started steps in workflow-step order", () => {
    const nav = stepNavFor(workflowSteps, "job2");
    assert.ok(nav);
    assert.deepEqual(nav.ids, ["job1", "job2", "job3"]);
    assert.equal(nav.index, 1);
    assert.equal(nav.label("job1"), "plan");
    assert.equal(nav.label("job3"), "review");
  });

  it("skips steps that have not started (no jobId)", () => {
    const nav = stepNavFor(
      [{ id: "plan", jobId: "job1" }, { id: "build" }, { id: "review", jobId: "job3" }],
      "job1"
    );
    assert.ok(nav);
    assert.deepEqual(nav.ids, ["job1", "job3"]);
    assert.equal(nav.index, 0);
  });

  it("returns undefined for a single-step workflow", () => {
    assert.equal(stepNavFor([{ id: "plan", jobId: "job1" }], "job1"), undefined);
    assert.equal(stepNavFor([{ id: "plan", jobId: "job1" }, { id: "build" }], "job1"), undefined);
  });

  it("returns undefined for an unknown job id", () => {
    assert.equal(stepNavFor(workflowSteps, "job9"), undefined);
  });
});

describe("jobDetailSpec footer nav indicator", () => {
  function modalState(overrides: Partial<ModalState> = {}): ModalState {
    return {
      jobId: "job2",
      title: "Build the thing",
      model: "sonnet",
      effort: "medium",
      prompt: "do it",
      blocks: [],
      finished: false,
      requestRender: () => {},
      ...overrides
    };
  }

  function footerRows(state: ModalState) {
    return jobDetailSpec(state).footerRows({ theme: fakeTheme() as any, innerWidth: 80 });
  }

  it("renders the step indicator when nav is present", () => {
    const nav = stepNavFor(
      [{ id: "plan", jobId: "job1" }, { id: "build", jobId: "job2" }, { id: "review", jobId: "job3" }],
      "job2"
    );
    const rows = footerRows(modalState({ nav }));

    // One row: scroll keys + step indicator flush left, Esc close flush right
    // (headerRow's gap math; innerWidth 80 − left 43 − right 9 = 28 spaces).
    assert.equal(rows.length, 2);
    assert.equal(rows[0], null);
    const row = rows[1] as string;
    assert.ok(
      row.startsWith("↑↓ scroll · ⇧↑↓ page · ← → step build · 2/3"),
      `expected step indicator flush left, got: ${JSON.stringify(row)}`
    );
    assert.ok(row.endsWith("Esc close"), `expected Esc close flush right, got: ${JSON.stringify(row)}`);
    assert.ok(row.includes(" ".repeat(28)), "expected a right-align gap between left and right halves");
  });

  it("keeps the hint-only footer for standalone jobs", () => {
    const rows = footerRows(modalState());

    assert.equal(rows.length, 2);
    assert.equal(rows[0], null);
    const row = rows[1] as string;
    assert.ok(row.startsWith("↑↓ scroll · ⇧↑↓ page"));
    assert.ok(row.endsWith("Esc close"));
    assert.ok(!row.includes("step"), "standalone footer must not show a step indicator");
  });
});
