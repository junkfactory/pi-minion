import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Minimatch, minimatch } from "minimatch";
import type { KeyId } from "@earendil-works/pi-tui";
import type { AdapterArgs, MinionConfig } from "./adapters/types.js";

const CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "pi-minion.json");
export const USER_CONFIG_PATH = join(getAgentDir(), "extensions", "pi-minion.json");
export const DEFAULT_PRUNE_AFTER_DAYS = 7;
// Bounds raw stream-json (thinking, tool inputs/outputs, text deltas — not
// just the final report), so a review reading several files can legitimately
// produce a few MB before finishing. This is a disk/runaway-process backstop
// (a stuck tool-call loop can grow stdout.json for the full `timeoutMs`
// window regardless of `maxBudgetUsd`), not a cost control — configurable
// per pi-minion.json since what counts as "runaway" depends on expected
// workloads.
export const DEFAULT_MAX_OUTPUT_BYTES = 15_000_000;
// A clean-exit result is inlined into the primary session's context via
// pi.sendMessage, unlike the exceededOutputLimit/timedOut cases (which
// already point at stdoutPath instead of inlining). A large result would
// otherwise burn the primary agent's context for free; past this cap it's
// truncated with a pointer to the full text on disk instead.
export const DEFAULT_MAX_RESULT_PREVIEW_BYTES = 50_000;
// Caps the model-facing completion message's result body: the display
// entry (excluded from model context) keeps the full
// maxResultPreviewBytes preview, so this only bounds what the main
// agent's model re-sends every turn until compaction. 0 = pointer-only.
export const DEFAULT_MAX_RESULT_CONTEXT_BYTES = 4_000;
// alt+j: unbound in Pi's default keybindings.json (docs/keybindings.md) —
// unlike most letters, neither its ctrl+ nor alt+ form collides with an
// editor, session, model, or tree-navigation action.
const DEFAULT_SHORTCUT = "alt+j";
// Bounds for the turn cap, shared by MinionConfig.maxTurns (the optional
// config default) and MinionRequest.maxTurns. There is no DEFAULT_MAX_TURNS on
// purpose: "unlimited" is the absence of a cap, so an omitted maxTurns stays
// undefined end to end rather than every run inheriting a number. 100000 is
// far past any real workload — it only keeps a typo (e.g. a pasted epoch) from
// passing as a limit.
export const MIN_MAX_TURNS = 1;
export const MAX_MAX_TURNS = 100_000;

// A cap must be a whole number of turns inside the bounds: flooring 2.5 would
// enforce a cap the caller never asked for, and 0 would forbid every turn.
export function isValidMaxTurns(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_MAX_TURNS && value <= MAX_MAX_TURNS;
}

// A countdown must be a whole number of seconds inside 0..3600: 0 disables
// auto-approve, and a fractional delay would render an unreadable timer.
export function isValidAutoApproveSeconds(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 3600;
}

// Merges a user-supplied override object over `base`. Falls back to `base`
// unchanged (with a console warning) on unparsable or non-object JSON,
// rather than throwing — a broken override shouldn't break the extension.
export function applyConfigOverride<T extends object>(
  base: T,
  overrideRawText: string | undefined,
  overridePath: string = USER_CONFIG_PATH
): T {
  if (overrideRawText === undefined) return base;
  let overrides: unknown;
  try {
    overrides = JSON.parse(overrideRawText);
  } catch (error) {
    console.error(`Warning: could not parse ${overridePath}: ${error}`);
    return base;
  }
  if (typeof overrides !== "object" || overrides === null || Array.isArray(overrides)) {
    console.error(`Warning: ignoring ${overridePath} — expected a JSON object`);
    return base;
  }
  return { ...base, ...overrides };
}

export async function loadConfig(overridePath: string = USER_CONFIG_PATH): Promise<MinionConfig> {
  const base = JSON.parse(await readFile(CONFIG_PATH, "utf8")) as MinionConfig;
  const overrideText = existsSync(overridePath)
    ? await readFile(overridePath, "utf8")
    : undefined;
  const config = applyConfigOverride(base, overrideText, overridePath);
  const adapterArgs =
    config.adapterArgs === undefined ? undefined : normalizeAdapterArgs(config.adapterArgs);
  if (
    (config.allowedTools !== undefined && !isStrings(config.allowedTools)) ||
    (config.models !== undefined && !isAllowDenyShape(config.models)) ||
    (config.providers !== undefined && !isAllowDenyShape(config.providers)) ||
    (config.adapterArgs !== undefined && adapterArgs === undefined) ||
    (config.usageNotes !== undefined && !isStrings(config.usageNotes)) ||
    (config.routingTable !== undefined && !isRoutingTableShape(config.routingTable)) ||
    (config.costGate !== undefined && !isStrings(config.costGate)) ||
    (config.maxTurns !== undefined && !isValidMaxTurns(config.maxTurns)) ||
    (config.workflowAutoApproveSeconds !== undefined &&
      !isValidAutoApproveSeconds(config.workflowAutoApproveSeconds))
  ) {
    throw new Error(
      overrideText !== undefined
        ? `Invalid pi-minion configuration (after merging ${overridePath} over ${CONFIG_PATH})`
        : `Invalid pi-minion configuration: ${CONFIG_PATH}`
    );
  }
  if (adapterArgs !== undefined) config.adapterArgs = adapterArgs;
  return config;
}

// Empty models.allowed means "no static allowlist": every model a present
// adapter can own is allowed (with the pi adapter routing against the live
// catalog, that's every credential-available model on this machine; unknown
// ids still fail at startJob with "Unknown model"). A non-empty list is a
// strict whitelist — entries are minimatch globs (see modelMatchesPattern),
// the same surface as models.blocked.
// Glob options shared by models and providers entries. Case-insensitive, as
// pi's enabledModels is. Negation is off: these are OR allow/deny lists, where
// a "!pattern" would match everything except it — exclusions belong in
// models.blocked / providers.blocked.
const GLOB_OPTIONS = { nocase: true, nonegate: true } as const;

// Glob-match the raw request string: "*" within a path segment, "?" one
// character, "[seq]" a class, "{a,b}" alternatives, extglobs, and "**" across
// segments. "*" does not cross "/", so "opencode/*" never matches
// "opencode-go/..." — a provider-qualified "opencode-go/gpt-6-luna" needs
// "opencode-go/*" or an exact entry, and help/validateRequest share the rule.
export function modelMatchesPattern(model: string, pattern: string): boolean {
  return minimatch(model, pattern, GLOB_OPTIONS);
}

// True when an entry uses glob syntax, via minimatch's own parse (any
// non-literal part, or brace alternatives). The help list uses it to tell an
// expandable pattern from a concrete id, so a glob matching nothing is ignored
// rather than listed literally. Parsed with default matching options on
// purpose: under nocase, hasMagic() reports plain ids as magic.
export function isModelPattern(pattern: string): boolean {
  return new Minimatch(pattern, { magicalBraces: true }).hasMagic();
}

// Validates the { allowed?: string[]; blocked?: string[] } filter blocks
// (models, providers) without normalizing: the isModel*/isProvider* helpers
// default each missing side to [].
function isAllowDenyShape(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const { allowed, blocked } = value as { allowed?: unknown; blocked?: unknown };
  const strings = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((i) => typeof i === "string"));
  return strings(allowed) && strings(blocked);
}

const isStrings = (v: unknown) => Array.isArray(v) && v.every((i) => typeof i === "string");

// Validates the routingTable map shape without normalizing: each value must
// be an object with `first` and `fallback` string fields. Policy-only — the
// entries are rendered verbatim into run_pi_minion's prompt guidelines.
function isRoutingTableShape(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value).every(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      !Array.isArray(entry) &&
      typeof (entry as { first?: unknown }).first === "string" &&
      typeof (entry as { fallback?: unknown }).fallback === "string"
  );
}

// Returns the normalized map, or undefined if any entry is invalid
// (neither a string[] nor an object with optional string[] args/preExec).
function normalizeAdapterArgs(value: unknown): Record<string, AdapterArgs> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const out: Record<string, AdapterArgs> = {};
  for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isStrings(entry)) {
      out[name] = { args: [...entry as string[]], preExec: [] };
    } else if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
      const { args, preExec } = entry as { args?: unknown; preExec?: unknown };
      if ((args !== undefined && !isStrings(args)) || (preExec !== undefined && !isStrings(preExec))) return undefined;
      out[name] = { args: [...(args as string[] | undefined ?? [])], preExec: [...(preExec as string[] | undefined ?? [])] };
    } else {
      return undefined;
    }
  }
  return out;
}

export function isModelBlocked(config: Pick<MinionConfig, "models">, model: string): boolean {
  return (config.models?.blocked ?? []).some((p) => modelMatchesPattern(model, p));
}

export function isModelAllowed(config: Pick<MinionConfig, "models">, model: string): boolean {
  if (isModelBlocked(config, model)) return false;
  const allowed = config.models?.allowed ?? [];
  return allowed.length === 0 || allowed.some((p) => modelMatchesPattern(model, p));
}

export function isProviderBlocked(
  config: Pick<MinionConfig, "providers">,
  provider: string
): boolean {
  const lower = provider.toLowerCase();
  return (config.providers?.blocked ?? []).some((p) => modelMatchesPattern(lower, p.toLowerCase()));
}

// Same contract as isModelAllowed: blocked wins, empty allowed = no
// allowlist; pattern matching reuses modelMatchesPattern (minimatch globs),
// case-insensitive on both sides.
export function isProviderAllowed(
  config: Pick<MinionConfig, "providers">,
  provider: string
): boolean {
  if (isProviderBlocked(config, provider)) return false;
  const allowed = config.providers?.allowed ?? [];
  return allowed.length === 0 || allowed.some((p) => modelMatchesPattern(provider.toLowerCase(), p.toLowerCase()));
}

export function resolveShortcut(config: Pick<MinionConfig, "shortcut">): KeyId {
  return (config.shortcut ?? DEFAULT_SHORTCUT) as KeyId;
}

// Pi snapshots each extension's registered shortcuts exactly once, right
// after the extension factory returns (before any later microtask/IO
// continuation runs) — a pi.registerShortcut() call made from inside an
// awaited loadConfig().then(...) loses that race and is silently never
// picked up, with no error surfaced anywhere. Reading just the shortcut and
// showGlyphs fields synchronously lets the factory register the shortcut and
// set the glyph flag before that snapshot is taken; everything else
// config-dependent can still use the async loadConfig().
export function readShortcutConfigSync(
  overridePath: string = USER_CONFIG_PATH
): Pick<MinionConfig, "shortcut" | "showGlyphs"> {
  let base: Pick<MinionConfig, "shortcut" | "showGlyphs">;
  try {
    base = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Pick<MinionConfig, "shortcut">;
  } catch {
    base = {};
  }
  const overrideText = existsSync(overridePath) ? readFileSync(overridePath, "utf8") : undefined;
  return applyConfigOverride(base, overrideText, overridePath);
}

let testPromptConfig: ReturnType<typeof readPromptConfigSync> | undefined;
export function setPromptConfigForTest(v: typeof testPromptConfig) { testPromptConfig = v; }

// Synchronously reads the prompt-policy fields (routingTable + costGate),
// mirroring readShortcutConfigSync. The bundled pi-minion.json carries no
// defaults for these keys, so both come from the user override file only:
// unset routingTable → undefined, unset costGate → [].
export function readPromptConfigSync(overridePath: string = USER_CONFIG_PATH): {
  routingTable?: Record<string, { first: string; fallback: string }>;
  costGate: string[];
} {
  // While the seam is set the overridePath argument is ignored: the seam
  // short-circuits before any file read.
  if (testPromptConfig !== undefined) return testPromptConfig;
  let base: {
    routingTable?: Record<string, { first: string; fallback: string }>;
    costGate?: string[];
  } = {};
  try {
    base = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    base = {};
  }
  const overrideText = existsSync(overridePath) ? readFileSync(overridePath, "utf8") : undefined;
  const merged = applyConfigOverride(base, overrideText, overridePath);
  return { routingTable: merged.routingTable, costGate: merged.costGate ?? [] };
}
