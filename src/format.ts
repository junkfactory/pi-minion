import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { formatTokenUsage } from "./minion.ui.js";
import { formatModelEffort } from "./model-display.js";
import type { ModelBreakdown, TokenCounts, UsageTotals } from "./adapters/types.js";
import { truncate } from "./adapters/util.js";

const MAX_TITLE_LENGTH = 48;

export type UsageFields = Partial<Omit<UsageTotals, "perModel">>;

// Flattens a job's final usage into the fields both the posted frontmatter
// and the result message's details carry.
export function usageFields(usage: UsageTotals | undefined): UsageFields {
  return {
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
    cacheWriteTokens: usage?.cacheWriteTokens,
    cacheReadTokens: usage?.cacheReadTokens,
    totalCostUsd: usage?.totalCostUsd
  };
}

// A workflow's distinct step models, comma-joined, for log lines.
export function distinctModels(steps: ReadonlyArray<{ model: string }>): string {
  return [...new Set(steps.map((step) => step.model))].join(",");
}

// A CLI's final usage totals in the widget's TokenCounts shape.
export function tokenCountsFromUsage(usage: UsageTotals): TokenCounts {
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    cacheWrite: usage.cacheWriteTokens,
    cacheRead: usage.cacheReadTokens
  };
}

export function deriveJobTitle(task: string, maxLength = MAX_TITLE_LENGTH): string {
  const firstLine = task.trim().split(/\r?\n/)[0] ?? "";
  const stripped = firstLine.replace(/[`*_#>]/g, "").trim();
  return stripped ? truncate(stripped, maxLength) : "pi minion task";
}

const THINKING_QUIPS: Record<string, string> = {
  low: "barely trying...",
  medium: "mid, and proud of it...",
  high: "putting in real work this time...",
  xhigh: "overthinking, on purpose...",
  max: "shopping for Louis Vuitton bags..."
};

export function thinkingPlaceholder(effort: string | undefined): string {
  if (!effort) return "Thinking... or am I? No idea how hard, actually...";
  const quip = THINKING_QUIPS[effort];
  return quip ? `Thinking in ${effort} effort — ${quip}` : `Thinking in ${effort}...`;
}

export function describeJobResult(outcome: {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  // The idle window that fired, when the timeout was an inactivity backstop:
  // absent callers (and unknown windows) keep the plain timeout wording.
  idleTimeoutMs?: number;
  exceededOutputLimit: boolean;
  finalResult: string | undefined;
  stderrTail: string;
  stdoutPath: string;
  // The adapter's rawOutputHint — how to read stdoutPath's format.
  rawOutputHint: string;
  // Reason from the CLI's streamed error event, when the run failed without
  // a result (pi's message_end stopReason "error"). Surfaced inline so the
  // failure text doesn't stop at "no result".
  modelError?: string;
}): string {
  // Both partial-output cases point at stdoutPath instead of reading it back
  // and inlining what could be megabytes of recovered text into the caller's
  // context — they can grep/read it themselves if they need it.
  const partialOutputHint = `Output captured before the cutoff is at ${outcome.stdoutPath} — ${outcome.rawOutputHint} Read it directly if you need the partial output.`;
  const modelErrorLine = outcome.modelError ? `\nModel error: ${outcome.modelError}` : "";
  if (outcome.exceededOutputLimit) {
    return `Pi minion stopped because its output exceeded the configured limit before finishing. ${partialOutputHint}`;
  }
  if (outcome.timedOut) {
    // A killed `claude` process typically self-reports as exit code
    // 128+SIGTERM(15)=143 with no stderr, rather than surfacing as a
    // Node-level signal — checking timedOut explicitly (set only when the
    // *idle* timer fires) is what distinguishes this from a generic non-zero
    // exit below.
    return outcome.idleTimeoutMs === undefined
      ? `Pi minion timed out before finishing and was stopped. ${partialOutputHint}`
      : `Pi minion stopped after going silent for over ${formatDurationMs(outcome.idleTimeoutMs)} with no output. ${partialOutputHint}`;
  }
  if (outcome.code === 0) {
    if (outcome.finalResult) return outcome.finalResult;
    // Exit 0 with no result event is how the pi CLI reports a failed model
    // turn (message_end stopReason "error"): a clean process exit, a failed
    // run — frame it as the failure it is and point at the diagnostics.
    return `Pi minion exited without producing a result event — the run failed before reporting an answer.${modelErrorLine}${outcome.stderrTail ? `\n${outcome.stderrTail}` : ""}\nRaw output is at ${outcome.stdoutPath} — ${outcome.rawOutputHint} Read it directly for the failure details.`;
  }
  const failureHeader = `Pi minion failed (exit ${outcome.code ?? "unknown"}${
    outcome.signal ? `, signal ${outcome.signal}` : ""
  }).${modelErrorLine}${outcome.stderrTail ? `\n${outcome.stderrTail}` : ""}`;
  // A result event can still arrive before a later non-zero exit (e.g. the
  // minion reported its final answer, then crashed during cleanup) — surface
  // it rather than discarding it, but flag it since a failing exit means the
  // run didn't complete cleanly and the result may not reflect finished work.
  return outcome.finalResult
    ? `${failureHeader}\n\n**Note:** a result was captured before the failure; it may be incomplete.\n\n${outcome.finalResult}`
    : failureHeader;
}

export function formatCostUsd(totalCostUsd: number | undefined): string {
  return totalCostUsd === undefined ? "n/a" : `$${totalCostUsd.toFixed(4)}`;
}

// Whole seconds is the finest grain worth showing for a wall-clock limit, so
// a 45s limit reads "45s" rather than "45000ms"; zero remainders are dropped.
export function formatDurationMs(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (totalSeconds < 60) return `${seconds}s`;
  if (hours < 1) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}

// Renders a "(claude-haiku-4-5-20251001 37.0K + claude-sonnet-5 10.0K)" suffix, largest contributor
// first, so a run that quietly delegated to another model is visible right
// next to the total it fed into. Omitted for a single-model run — the
// breakdown would just repeat the total field.
export function formatModelBreakdown(
  perModel: ModelBreakdown[] | undefined,
  getValue: (entry: ModelBreakdown) => number,
  formatValue: (value: number) => string
): string {
  if (!perModel || perModel.length < 2) return "";
  const parts = [...perModel]
    .sort((a, b) => getValue(b) - getValue(a))
    .map((entry) => `${entry.model} ${formatValue(getValue(entry))}`);
  return ` (${parts.join(" + ")})`;
}

// Same convention as formatModelBreakdown above, but each model gets the
// full ↑/↓/→/← breakdown (a single number per model wouldn't say anything
// useful — see formatTokenUsage) rather than one value; sorted by each
// model's combined token count, largest first.
export function formatTokenModelBreakdown(
  perModel: ModelBreakdown[] | undefined
): string {
  if (!perModel || perModel.length < 2) return "";
  const combined = (entry: ModelBreakdown) =>
    entry.inputTokens + entry.outputTokens + entry.cacheWriteTokens + entry.cacheReadTokens;
  const parts = [...perModel]
    .sort((a, b) => combined(b) - combined(a))
    .map(
      (entry) =>
        `${entry.model} ${formatTokenUsage(entry.inputTokens, entry.outputTokens, entry.cacheWriteTokens, entry.cacheReadTokens)}`
    );
  return ` (${parts.join(" + ")})`;
}

// Prepended to every completion message regardless of outcome (success,
// failure, timeout, output-limit, spawn error) — tokens/cost are only known
// when the minion process exited on its own and emitted a final `result` event
// (see streamedUsage), so they read "n/a" when it was killed before getting
// there.
export function formatJobFrontmatter(
  params: UsageFields & {
    jobId: string;
    // Adapter-CLI identity ("claude"/"pi"/…), not a minion name — the report header names the CLI that ran the job, so the key intentionally stays `agent`.
    agent: string;
    model: string;
    resolvedModel?: string;
    effort?: string;
    perModel?: ModelBreakdown[];
    maxBudgetUsd: number;
    // Whether the adapter actually enforces maxBudgetUsd. false renders the
    // field as advisory, so a reader never mistakes the number for a stop.
    budgetEnforced?: boolean;
    // The limit that actually applied: the request's timeoutMs, else the
    // config default.
    timeoutMs: number;
    // The turn cap that actually applied, in resolution order: the request's
    // own value, else a pinned schedule step's value (a schedule stores what
    // it resolved at creation time), else the config default. null/missing
    // means no cap was applied, so the field renders "none".
    maxTurns?: number | null;
    jobDir: string;
    // Only set when the minion's full result was actually written to disk
    // (the clean-exit, non-empty-result path) — omitted for timeouts,
    // output-limit kills, and spawn errors, none of which produce a result.md.
    reportPath?: string;
    // "<workflow title> › <step id>"; set only for workflow steps.
    step?: string;
  }
): string {
  return [
    `# Pi Minion: ${params.agent}`,
    "---",
    `model: ${formatModelEffort({
      model: params.model,
      resolvedModel: params.resolvedModel,
      effort: params.effort
    }).text}`,
    `job_id: ${params.jobId}`,
    ...(params.step ? [`step: ${params.step}`] : []),
    `token_usage: ${formatTokenUsage(params.inputTokens, params.outputTokens, params.cacheWriteTokens, params.cacheReadTokens)}${formatTokenModelBreakdown(params.perModel)}`,
    // "$" escaped: pi-tui reads an unpaired "$" as still-streaming inline
    // LaTeX and prints the rest of the paragraph raw, report link included.
    `cost_usd: ${formatCostUsd(params.totalCostUsd)}${formatModelBreakdown(params.perModel, (entry) => entry.costUsd, (n) => formatCostUsd(n))}`.replaceAll("$", "\\$"),
    `budget_usd: \\$${params.maxBudgetUsd}${params.budgetEnforced === false ? " (not enforced)" : ""}`,
    `maxTurns: ${params.maxTurns ?? "none"}`,
    `timeout: ${formatDurationMs(params.timeoutMs)}`,
    `output_path: ${params.jobDir}`,
    // A markdown link so pi's renderer makes it clickable (OSC 8). Only the
    // filename shows — its directory is output_path, right above.
    ...(params.reportPath ? [`report: [${basename(params.reportPath)}](${pathToFileURL(params.reportPath).href})`] : []),
    "",
    // A blank line must separate the last field from this closing fence — a
    // "---" directly under a paragraph with no gap is CommonMark's setext
    // heading syntax, so without it markdown renderers turn every field
    // above into a bolded H2 instead of leaving them as plain text. The
    // heading above is unaffected: an ATX "# ..." heading is a complete
    // block on its own, so the "---" right after it is always a plain rule.
    "---"
  ].join("\n");
}

// The capability notices that precede a minion result: the facts
// (adapter.describeUnsupported) as a Warning, the actionable half
// (adapter.describePolicy) as a Policy line. Both are markdown paragraphs
// separated from the frontmatter and from the result body by a blank line.
// "" when there is nothing to say.
export function formatNotices(warnings: string[], policies: string[] = []): string {
  const parts: string[] = [];
  if (warnings.length > 0) parts.push(`**Warning:** ${warnings.join(" ")}`);
  if (policies.length > 0) parts.push(`**Policy:** ${policies.join(" ")}`);
  return parts.length > 0 ? `\n\n${parts.join("\n\n")}` : "";
}

// Only the clean-exit path inlines its full result into the primary
// session's context (the other outcomes already point at stdoutPath
// instead) — so it's the one that needs a size cap of its own. Line-based
// display (matching how a Read tool reports its own truncation) so the
// "offset" in the notice is directly usable against resultPath; byte-based
// cutoff (matching maxOutputBytes' reasoning) since that's what actually
// costs the caller context. maxBytes <= 0 is pointer-only: no body at all.
export function truncateResultForContext(
  text: string,
  resultPath: string,
  maxBytes: number
): string {
  if (maxBytes <= 0)
    return `[Omitted: 0-byte context limit. Full result at ${resultPath} — read it only when necessary.]`;
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const lines = text.split(/\r?\n/);
  let bytes = 0;
  let shown = 0;
  while (shown < lines.length) {
    const lineBytes = Buffer.byteLength(lines[shown] + "\n");
    if (shown > 0 && bytes + lineBytes > maxBytes) break;
    bytes += lineBytes;
    shown++;
  }
  const kb = (maxBytes / 1000).toFixed(1);
  const preview = lines.slice(0, shown).join("\n");
  return [
    `[Showing lines 1-${shown} of ${lines.length} (${kb}KB limit). Use offset=${shown + 1} to continue.]`,
    preview,
    `[Truncated: ${shown} lines shown (${kb}KB limit). Full result at ${resultPath} — read it directly from offset=${shown + 1} for the rest.]`
  ].join("\n");
}

// Whole-unit "ago" labels for finished-trail rows (meta.finishedAt, step
// finishedAt). Always called on past values; not a general "in X" formatter.
export function formatRelative(timestamp: number, now = Date.now()): string {
  const seconds = Math.floor((now - timestamp) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}
