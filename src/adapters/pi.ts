import type {
  AdapterCapabilities,
  AgentCliAdapter,
  ModelBreakdown,
  NormalizedEvent,
  MinionConfig,
  MinionRequest,
  TokenCounts,
  UsageTotals
} from "./types.js";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import {
  MINION_PROMPT_BASE,
  resolveTaskText,
  selectAllowedModels,
  selectAvailableModels,
  sumFields
} from "./util.js";
import {
  isModelAllowed,
  isModelBlocked,
  isProviderAllowed,
  modelMatchesPattern
} from "../config.js";

// Captured from the extension ctx by pi-minion.ts's session_start handler
// (same capture-and-refresh shape as jobUI's setCtx): the parent pi process
// already loaded the live model catalog + credentials, so routing checks real
// availability instead of hardcoded claims. The registry (not a snapshot) is
// held so getAvailable() reflects later credential changes.
let modelRegistry: ModelRegistry | undefined;

export function setModelRegistry(registry: ModelRegistry | undefined): void {
  modelRegistry = registry;
}

// help_pi_minion's universe when models.allowed is empty, and the strings its
// patterns expand against: every catalog entry as its provider-qualified id —
// the form help lists and pi's --model accepts ("provider/id"). Enumerating
// per provider (not bare ids) lets the providers.allowed/blocked gate judge a
// shared id once per provider: providersOf(ref) is that one provider, so
// blocking "opencode" hides opencode/* and keeps opencode-go/*, where a bare
// id would be judged against every backing provider at once. Derived aliases
// ("luna") are deliberately NOT enumerated — pi fuzzy-resolves them at spawn,
// so an alias can drift to a different version over time; the caller should
// settle on an exact id with the user instead. Aliases remain accepted at
// request time (ownsModel).
function enumerateModelRefs(): string[] {
  const available = modelRegistry?.getAvailable() ?? [];
  return [...new Set(available.map((model) => `${model.provider}/${model.id}`))];
}

// "provider/id" -> "id"; a string with no slash is already bare.
function bareId(model: string): string {
  const slash = model.indexOf("/");
  return slash === -1 ? model : model.slice(slash + 1);
}

// An exact models.allowed entry may be bare ("luna"), so list it qualified to
// keep the help list uniform. A string the catalog can't identify is echoed
// unchanged. Idempotent — an already qualified "provider/id" keeps its
// provider.
function qualifyModel(model: string): string[] {
  const providers = providersOf(model);
  if (providers.length === 0) return [model];
  const id = bareId(model);
  return providers.map((provider) => `${provider}/${id}`);
}

// models.allowed matches the raw request string, and pi accepts both "id" and
// "provider/id" for one model. Help lists the qualified form, so a bare
// allowlist entry must still gate the qualified request: check the request,
// then its bare id. Blocks are checked on both forms first, so the fallback
// can never rescue a blocked reference: a qualified entry ("github-copilot/claude*")
// only matches the qualified form (minimatch never crosses "/", so it cannot
// reach another provider's claude ids), while a bare entry ("claude*") blocks
// every provider whose bare id it matches, and a concrete-id entry reaches
// alias requests through the resolved-ref check: each resolved
// "provider/id" is tested against the block list on both its qualified and
// bare form, so the request is judged through the concrete entries the
// catalog resolves it to, not the alias string itself. A request is blocked
// through resolved refs only when EVERY match is blocked — a string shared
// with a non-blocked
// provider or version stays claimable, since pi resolves the concrete model
// at spawn. Strings the catalog cannot identify keep the raw check only.
function isPiModelAllowed(config: MinionConfig, model: string): boolean {
  const id = bareId(model);
  if (isModelBlocked(config, model) || (id !== model && isModelBlocked(config, id))) return false;
  // A request naming a catalog entry exactly is judged against the exact
  // entries alone: pi resolves an exact id first, so a suffix-matching
  // sibling ("x-gpt-6-luna" for a blocked "gpt-6-luna") must not re-admit
  // what the exact form blocks. The every-blocked rule then applies to
  // genuinely ambiguous alias resolution only.
  const exact = exactRefs(model);
  const refs = exact.length > 0 ? exact : resolvedRefs(model);
  const blocked = (ref: string) => isModelBlocked(config, ref) || isModelBlocked(config, bareId(ref));
  if (refs.length > 0 && refs.every(blocked)) return false;
  return isModelAllowed(config, model) || (id !== model && isModelAllowed(config, id));
}

// pi's --model accepts patterns (short alias names like "luna" fuzzy-match
// and resolve to the latest version — verified: "--model luna" runs
// gpt-6-luna over gpt-5.6-luna), and any explicit "provider/id" reference is
// pi's own syntax, which no other adapter accepts. Routing mirrors that with
// a claim-only check against the available catalog (buildArgs passes the
// model through, so pi still does the actual version resolution): an exact
// bare id, a catalogued provider/id (bare or trailing alias — pi accepts
// "opencode-go/luna" for gpt-6-luna, verified via `pi auth check`), or an
// alias some available id ends with. claude-*/gemini-*/gpt-oss ids can appear in that catalog too (pi
// routes those providers itself) — safe because the registry checks the
// claude and agy adapters before this one. pi's own model matcher isn't
// publicly exported (only ModelRuntime-bound resolvers are), so this stays a
// small local approximation: narrower than pi's fuzzy matching, which at
// worst routes an exotic pattern to a clear "Unknown model" error instead of
// a spawn-time failure.
// Ungated, CLI-intrinsic claim (see the long header above for what pi
// accepts): a bare catalog id, a provider/id reference, or an alias some
// available id ends with. Config gating (providers/models) is layered on
// top in ownsModel.
export function rawOwnsModel(model: string): boolean {
  const available = modelRegistry?.getAvailable();
  if (!available) return false;
  const lower = model.toLowerCase();
  const slash = model.indexOf("/");
  if (slash !== -1) {
    const provider = lower.slice(0, slash);
    const alias = lower.slice(slash + 1);
    return available.some(
      (candidate) =>
        candidate.provider.toLowerCase() === provider &&
        // provider/alias too, mirroring the suffix match the bare-id path
        // allows: pi resolves "opencode-go/luna" to gpt-6-luna itself.
        (candidate.id.toLowerCase() === alias || candidate.id.toLowerCase().endsWith(`-${alias}`))
    );
  }
  return (
    available.some((candidate) => candidate.id.toLowerCase() === lower) ||
    available.some((candidate) => candidate.id.toLowerCase().endsWith(`-${lower}`))
  );
}

// The catalog entries a request string resolves to — the exact bare id, a
// catalogued provider/id reference, or every entry an alias suffix matches
// (aliases can span providers: "luna" over opencode-go and amazon-bedrock).
// Deliberately mirrors rawOwnsModel's match logic so claim, attribution, and
// block resolution never disagree; [] = catalog can't identify it.
function catalogMatches(model: string): NonNullable<ReturnType<ModelRegistry["getAvailable"]>> {
  const available = modelRegistry?.getAvailable();
  if (!available) return [];
  const lower = model.toLowerCase();
  const slash = lower.indexOf("/");
  const alias = slash === -1 ? lower : lower.slice(slash + 1);
  return available.filter(
    (c) =>
      (slash === -1 || c.provider.toLowerCase() === lower.slice(0, slash)) &&
      (c.id.toLowerCase() === alias || c.id.toLowerCase().endsWith(`-${alias}`))
  );
}

// Provider identities pi would route this model string to, deduped.
export function providersOf(model: string): string[] {
  return [...new Set(catalogMatches(model).map((c) => c.provider))];
}

// Concrete "provider/id" refs a request string resolves to — each matching
// entry's own id, so an alias request is judged through the ids pi would
// resolve it to, not the alias string itself.
function resolvedRefs(model: string): string[] {
  return [...new Set(catalogMatches(model).map((c) => `${c.provider}/${c.id}`))];
}

// Concrete "provider/id" refs a request names exactly — the exact bare id or
// exact provider/id form, without the alias suffix match. Narrower than
// catalogMatches on purpose: a request that names a catalog entry exactly is
// judged against only these, so a suffix-matching sibling cannot re-admit a
// blocked model the exact form names. [] = no exact entry.
function exactRefs(model: string): string[] {
  const available = modelRegistry?.getAvailable();
  if (!available) return [];
  const lower = model.toLowerCase();
  const slash = lower.indexOf("/");
  return [
    ...new Set(
      available
        .filter((c) =>
          slash === -1
            ? c.id.toLowerCase() === lower
            : c.provider.toLowerCase() === lower.slice(0, slash) && c.id.toLowerCase() === lower.slice(slash + 1)
        )
        .map((c) => `${c.provider}/${c.id}`)
    )
  ];
}

export function buildArgs(request: MinionRequest, config: MinionConfig): string[] {
  // --mode rpc streams the same JSONL events as --mode json and adds the
  // stdin command channel, so the task itself travels over stdin (stdinPrompt
  // below) instead of argv, and mid-run steering can be written to that same
  // open channel. --no-extensions keeps the child from loading pi-minion
  // itself (recursive minions) and any other user extension.
  return [
    "--mode",
    "rpc",
    "--no-session",
    "--no-extensions",
    "--model",
    request.model,
    "--thinking",
    request.effort,
    "--append-system-prompt",
    request.systemPrompt ?? MINION_PROMPT_BASE,
    ...(config.adapterArgs?.pi?.args ?? [])
  ];
}

// rpc-mode stdin commands, one newline-terminated JSON object per line. Each
// line is acknowledged by a `{"type":"response","command":…}` record on
// stdout — an ack, not an event (parseLine drops it). Verified against pi
// 1.5.0: acks carry data.disposition "started" for a prompt and "queued" for
// steer/follow_up, and agent_settled follows the run's last turn.
export function promptFrame(message: string): string {
  return `${JSON.stringify({ type: "prompt", message })}\n`;
}

// Delivered after the current assistant turn finishes its tool calls, before
// the next model call.
export function steerFrame(message: string): string {
  return `${JSON.stringify({ type: "steer", message })}\n`;
}

// Delivered only once the minion has no more work to do.
export function followUpFrame(message: string): string {
  return `${JSON.stringify({ type: "follow_up", message })}\n`;
}

export function abortFrame(): string {
  return `${JSON.stringify({ type: "abort" })}\n`;
}

export function environment(): NodeJS.ProcessEnv {
  // pi reads provider credentials (OAuth/API keys) from its agent dir under
  // HOME, or from PI_CODING_AGENT_DIR when that's overridden.
  const names = ["HOME", "LANG", "PATH", "PI_CODING_AGENT_DIR", "TERM", "USER"];
  return Object.fromEntries(
    names.flatMap((name) =>
      process.env[name] ? [[name, process.env[name]]] : []
    )
  );
}

type PiUsage = {
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
  cost?: { total?: unknown };
};

type PiContentPart = { type?: unknown; text?: unknown };

type PiMessage = {
  role?: unknown;
  content?: unknown;
  model?: unknown;
  responseModel?: unknown;
  usage?: PiUsage;
  stopReason?: unknown;
  errorMessage?: unknown;
};

type PiEvent = {
  type?: unknown;
  assistantMessageEvent?: { type?: unknown; delta?: unknown };
  message?: PiMessage;
  messages?: unknown;
  toolCallId?: unknown;
  toolName?: unknown;
  args?: unknown;
  result?: { content?: unknown };
  isError?: unknown;
  // Set on agent_settled: true when the run ended because it was aborted.
  aborted?: unknown;
};

// usage.reasoning is already included in output (per pi's message-types
// docs), so it's not added again.
function tokenDelta(usage: PiUsage | undefined): TokenCounts {
  return {
    input: sumFields([usage?.input]),
    output: sumFields([usage?.output]),
    cacheWrite: sumFields([usage?.cacheWrite]),
    cacheRead: sumFields([usage?.cacheRead])
  };
}

function joinText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const texts = (content as PiContentPart[]).flatMap((part) =>
    part?.type === "text" && typeof part.text === "string" ? [part.text] : []
  );
  return texts.length ? texts.join("") : undefined;
}

// responseModel is null unless the provider answered with a different model
// than requested.
function messageModel(message: PiMessage): string | undefined {
  const model = message.responseModel || message.model;
  return typeof model === "string" && model ? model : undefined;
}

// agent_end carries every message the run produced; each assistant
// message's usage covers only that one model call, so the run's totals are
// their sum.
function usageTotals(messages: PiMessage[]): UsageTotals {
  const perModel = new Map<string, ModelBreakdown>();
  for (const message of messages) {
    const model = messageModel(message) ?? "unknown";
    const delta = tokenDelta(message.usage);
    const entry = perModel.get(model) ?? {
      model,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 0,
      cacheReadTokens: 0
    };
    entry.costUsd += sumFields([message.usage?.cost?.total]);
    entry.inputTokens += delta.input;
    entry.outputTokens += delta.output;
    entry.cacheWriteTokens += delta.cacheWrite;
    entry.cacheReadTokens += delta.cacheRead;
    perModel.set(model, entry);
  }
  const rows = [...perModel.values()];
  return {
    totalCostUsd: sumFields(rows.map((row) => row.costUsd)),
    inputTokens: sumFields(rows.map((row) => row.inputTokens)),
    outputTokens: sumFields(rows.map((row) => row.outputTokens)),
    cacheWriteTokens: sumFields(rows.map((row) => row.cacheWriteTokens)),
    cacheReadTokens: sumFields(rows.map((row) => row.cacheReadTokens)),
    perModel: rows
  };
}

export function parseLine(line: string): NormalizedEvent[] {
  let parsed: PiEvent;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  const events: NormalizedEvent[] = [];
  // rpc mode acknowledges each stdin command with a `response` record. That is
  // channel bookkeeping, not run progress: drop it here so the event path stays
  // identical to --mode json's. queue_update snapshots (what is still queued)
  // match no branch below either, so they yield no events for the same reason.
  if (parsed.type === "response") return events;
  if (parsed.type === "turn_start") {
    // One assistant turn began: the unit a turn cap counts.
    events.push({ kind: "turnStart" });
  } else if (parsed.type === "agent_settled") {
    // Pi is done with every automatic retry, compaction retry, and queued
    // follow-up — the run is verifiably over. agent_end is NOT this signal
    // (more work can still follow it); agent_settled is.
    events.push({
      kind: "runSettled",
      aborted: typeof parsed.aborted === "boolean" ? parsed.aborted : undefined
    });
  } else if (parsed.type === "message_update") {
    const update = parsed.assistantMessageEvent;
    if (update?.type === "text_start") {
      events.push({ kind: "textBlockStart" });
    } else if (update?.type === "text_delta" && typeof update.delta === "string" && update.delta) {
      events.push({ kind: "text", text: update.delta });
    } else if (update?.type === "thinking_delta") {
      events.push({ kind: "thinking" });
    }
  } else if (parsed.type === "message_end" && parsed.message?.role === "assistant") {
    const message = parsed.message;
    const model = messageModel(message);
    if (model) events.push({ kind: "model", model });
    if (message.usage) events.push({ kind: "usageDelta", delta: tokenDelta(message.usage) });
    const text = joinText(message.content);
    // Only a completed answer is a result — "toolUse" means another turn
    // follows, "error"/"aborted" leave the job without one.
    if (message.stopReason === "stop" && text !== undefined) {
      events.push({ kind: "result", result: text });
    } else if (message.stopReason === "error") {
      // The turn failed (provider/credential/config error): surface the
      // reason so the job's failure text isn't just "no result".
      events.push({
        kind: "error",
        message:
          typeof message.errorMessage === "string" && message.errorMessage
            ? message.errorMessage
            : "the model turn failed before producing a result"
      });
    }
  } else if (parsed.type === "tool_execution_start") {
    if (typeof parsed.toolCallId === "string" && typeof parsed.toolName === "string") {
      const args = parsed.args;
      events.push({
        kind: "toolUse",
        id: parsed.toolCallId,
        name: parsed.toolName,
        args:
          typeof args === "object" && args !== null && Object.keys(args).length > 0
            ? (args as Record<string, unknown>)
            : undefined
      });
    }
  } else if (parsed.type === "tool_execution_end") {
    if (typeof parsed.toolCallId === "string") {
      events.push({
        kind: "toolResult",
        id: parsed.toolCallId,
        output: joinText(parsed.result?.content),
        isError: parsed.isError === true
      });
    }
  } else if (parsed.type === "agent_end" && Array.isArray(parsed.messages)) {
    const assistantMessages = (parsed.messages as PiMessage[]).filter(
      (message) => message?.role === "assistant"
    );
    events.push({ kind: "usage", usage: usageTotals(assistantMessages) });
  }
  return events;
}

const capabilities: AdapterCapabilities = {
  supportsAllowedTools: false,
  supportsEffort: true,
  supportsMaxBudgetUsd: false,
  emitsTurnEvents: true,
  runSettledSource: "event"
};

export function describeUnsupported(_request: MinionRequest, _config: MinionConfig): string[] {
  return [
    "No cost ceiling — maxBudgetUsd is unenforced (cost is still reported).",
    "No allowedTools or permission classifier — every built-in pi tool call is auto-approved."
  ];
}

// The actionable half of describeUnsupported: what the calling agent has to
// do about it. The facts above read as a footnote ("no cost ceiling"), which
// the calling agent skims past as a $5 stop; the policy lines say what to do instead.
export function describePolicy(_request: MinionRequest, _config: MinionConfig): string[] {
  return [
    "This adapter enforces no cost ceiling — the budget_usd field is advisory only. Cap the run with maxTurns instead: the job is cancelled as soon as the turn cap is reached. And with a cheap model and low effort, each turn costs little.",
    "Every built-in pi tool call in this run is auto-approved — there is no permission gate. Scope the task so it needs no destructive tools, and verify the result yourself afterwards."
  ];
}

export function createPiAdapter(config: MinionConfig): AgentCliAdapter {
  // Provider gate against the bound config: providersOf "[]" = keep
  // (unidentifiable), otherwise every provider must pass isProviderAllowed.
  const providerGate = (model: string) => {
    const providers = providersOf(model);
    return providers.length === 0 || providers.every((p) => isProviderAllowed(config, p));
  };
  return {
    name: "pi",
    command: "pi",
    description: "The pi coding agent CLI — routes to OpenAI Codex (gpt-*) and any pi provider/id model",
    installHint: "install with `npm install -g @earendil-works/pi-coding-agent`",
    rawOutputHint:
      'raw JSONL, one JSON object per line; assistant text streams in "message_update" lines under assistantMessageEvent.delta where assistantMessageEvent.type is "text_delta", and each completed answer is in "message_end" lines under message.content.',
    permissionDeniedWarning:
      "one or more actions were denied during this run; the result below may be incomplete.",
    capabilities,
    ownsModel(model) {
      return rawOwnsModel(model) && providerGate(model) && isPiModelAllowed(config, model);
    },
    rawOwnsModel,
    availableModels() {
      const universe = enumerateModelRefs();
      const base = config.models?.allowed?.length
        ? selectAllowedModels(
            config.models.allowed,
            universe,
            rawOwnsModel,
            // pi's enabledModels matches a pattern against both the full
            // "provider/id" and the bare id, so a bare pattern reaches a
            // qualified ref here too.
            (ref, entry) =>
              modelMatchesPattern(ref, entry) || modelMatchesPattern(bareId(ref), entry)
          )
        : universe;
      return [
        ...new Set(
          selectAvailableModels(base, config, providersOf, (model) => isPiModelAllowed(config, model)).flatMap(
            qualifyModel
          )
        )
      ];
    },
    providersOf,
    startSession: (ctx) => setModelRegistry(ctx.modelRegistry),
    buildArgs,
    stdinPrompt: (request) => promptFrame(resolveTaskText(request)),
    capStopFrame: abortFrame,
    steerFrame: (message, deliverAs) =>
      deliverAs === "followUp" ? followUpFrame(message) : steerFrame(message),
    environment,
    parseLine,
    describeUnsupported,
    describePolicy,
    usageNotes() {
      return [];
    }
  };
}
