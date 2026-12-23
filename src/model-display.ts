import { providersOfModel, resolveAdapterForModel } from "./adapters/registry.js";

export type ModelDisplayInput = { model: string; resolvedModel?: string; effort?: string };
export type ModelDisplay = { modelText: string; effortText?: string; text: string };

const PLACEHOLDERS = new Set(["?", "-", "n/a"]);

function bareId(model: string): string {
  const slash = model.indexOf("/");
  return slash === -1 ? model : model.slice(slash + 1);
}

function leadingProvider(model: string): string | undefined {
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : undefined;
}

function adapterCommand(model: string): string | undefined {
  try {
    return resolveAdapterForModel(model).command;
  } catch {
    return undefined;
  }
}

function isPlaceholder(model: string): boolean {
  return PLACEHOLDERS.has(model.trim().toLowerCase());
}

function resolvedProvider(model: string, resolvedModel: string): string | undefined {
  const explicit = leadingProvider(resolvedModel);
  if (explicit) return explicit;
  const providers = providersOfModel(resolvedModel);
  if (providers.length === 1) return providers[0];
  return leadingProvider(model) ?? adapterCommand(model);
}

export function formatModelEffort(input: ModelDisplayInput): ModelDisplay {
  const trimmedResolved = input.resolvedModel?.trim();
  const resolvedModel = trimmedResolved ? trimmedResolved : undefined;
  const trimmedEffort = input.effort?.trim();
  const effortText = trimmedEffort ? `(${trimmedEffort})` : undefined;

  const base = resolvedModel ?? input.model;
  let modelText: string;
  if (isPlaceholder(base)) {
    modelText = base;
  } else if (resolvedModel) {
    const provider = resolvedProvider(input.model, resolvedModel);
    modelText = provider ? `${provider}/${bareId(resolvedModel)}` : resolvedModel;
  } else {
    const provider = adapterCommand(input.model);
    modelText = provider ? `${provider}/${bareId(input.model)}` : input.model;
  }

  return {
    modelText,
    effortText,
    text: effortText ? `${modelText} ${effortText}` : modelText
  };
}

// A minion-default step or schedule defers its model to the minion file; it
// displays as `minion <name>` (no effort parenthetical). A nameless empty step
// renders "" so callers drop its segment rather than print a blank one.
export function formatStepModelLabel(step: {
  model: string;
  effort?: string;
  minion?: string;
  resolvedModel?: string;
}): string {
  if (step.model.trim()) {
    return formatModelEffort({
      model: step.model,
      resolvedModel: step.resolvedModel,
      effort: step.effort
    }).text;
  }
  return step.minion ? `minion ${step.minion}` : "";
}

export function formatStepsModelEffort(
  steps: ReadonlyArray<{ model: string; effort?: string; minion?: string }>
): string {
  const formatted = new Set<string>();
  for (const step of steps) {
    const label = formatStepModelLabel(step);
    if (label) formatted.add(label);
  }
  return [...formatted].join(", ");
}
