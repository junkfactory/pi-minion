export const MAX_INHERITED_CONTEXT_BYTES = 512 * 1024;
export const MAX_TOOL_RESULT_CONTEXT_BYTES = 2 * 1024;

const MAX_INHERITED_HEAD_BYTES = 384 * 1024;
const MAX_INHERITED_TAIL_BYTES = 128 * 1024;
const NO_PRIOR_CONTEXT = "No prior context.";
const COMPACTION_LABEL = "Compaction summary of the earlier conversation:";
const AGENT_CONTEXT_LABEL = "Additional context from the delegating agent:";

export type ContextEntryLike = {
  type: string;
  message?: { role: string; content: unknown; toolName?: string };
  summary?: string;
  toolName?: string;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function hasText(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function truncateUtf8Head(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return { text: decoder.decode(bytes.subarray(0, end)), truncated: true };
}

function capTotalContext(text: string): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= MAX_INHERITED_CONTEXT_BYTES) return text;
  let headEnd = MAX_INHERITED_HEAD_BYTES;
  while (headEnd > 0 && (bytes[headEnd] & 0xc0) === 0x80) headEnd--;
  let tailStart = bytes.length - MAX_INHERITED_TAIL_BYTES;
  while (tailStart < bytes.length && (bytes[tailStart] & 0xc0) === 0x80) tailStart++;
  const head = decoder.decode(bytes.subarray(0, headEnd));
  const tail = decoder.decode(bytes.subarray(tailStart));
  const omitted = bytes.length - headEnd - (bytes.length - tailStart);
  return `${head}\n\n[... ${omitted} bytes omitted ...]\n\n${tail}`;
}

function textFromBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      if (hasText(block)) parts.push(block);
      continue;
    }
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (record.type === "text" && typeof record.text === "string" && hasText(record.text)) {
      parts.push(record.text);
    }
  }
  return parts.join("\n\n");
}

function assistantText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      if (hasText(block)) parts.push(block);
      continue;
    }
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (record.type === "text") {
      if (typeof record.text === "string" && hasText(record.text)) parts.push(record.text);
    } else if (record.type === "toolCall" || record.type === "tool_call") {
      const name = typeof record.name === "string" && record.name ? record.name : "unknown";
      parts.push(`[tool call: ${name}]`);
    }
  }
  return parts.join("\n\n");
}

function serializeEntry(
  entry: ContextEntryLike
): { kind: "compaction" | "conversation"; block: string } | undefined {
  if (entry.type === "compaction") {
    const summary = typeof entry.summary === "string" ? entry.summary : "";
    if (!hasText(summary)) return undefined;
    return { kind: "compaction", block: `${COMPACTION_LABEL}\n${summary}` };
  }
  if (entry.type !== "message" || !entry.message) return undefined;
  const { role, content } = entry.message;
  if (role === "system") return undefined;
  if (role === "user") {
    const text = textFromBlocks(content);
    if (!hasText(text)) return undefined;
    return { kind: "conversation", block: `User:\n${text}` };
  }
  if (role === "assistant") {
    const text = assistantText(content);
    if (!hasText(text)) return undefined;
    return { kind: "conversation", block: `Assistant:\n${text}` };
  }
  if (role === "toolResult") {
    const text = textFromBlocks(content);
    if (!hasText(text)) return undefined;
    const { text: capped, truncated } = truncateUtf8Head(text, MAX_TOOL_RESULT_CONTEXT_BYTES);
    const body = truncated ? `${capped}\n[... truncated]` : capped;
    const toolName = entry.message.toolName ?? entry.toolName ?? "unknown";
    return { kind: "conversation", block: `Tool result (${toolName}):\n${body}` };
  }
  return undefined;
}

function finishContext(blocks: string[]): string {
  if (blocks.length === 0) return NO_PRIOR_CONTEXT;
  return capTotalContext(blocks.join("\n\n"));
}

export function serializeInheritedContext(
  inherit: true | number,
  entries: ContextEntryLike[]
): string {
  if (inherit === true) {
    const blocks = entries
      .map((entry) => serializeEntry(entry)?.block)
      .filter((block): block is string => block !== undefined);
    return finishContext(blocks);
  }

  const userIndices: number[] = [];
  entries.forEach((entry, index) => {
    if (entry.type === "message" && entry.message?.role === "user") userIndices.push(index);
  });
  let windowStart = entries.length;
  if (userIndices.length > 0) {
    if (userIndices.length <= inherit) {
      windowStart = 0;
    } else {
      windowStart = userIndices[userIndices.length - inherit];
    }
  }

  const compactionBlocks: string[] = [];
  const windowBlocks: string[] = [];
  entries.forEach((entry, index) => {
    const serialized = serializeEntry(entry);
    if (!serialized) return;
    if (serialized.kind === "compaction") {
      compactionBlocks.push(serialized.block);
    } else if (index >= windowStart) {
      windowBlocks.push(serialized.block);
    }
  });
  return finishContext([...compactionBlocks, ...windowBlocks]);
}

// Maps the SDK's model-visible AgentMessages (buildSessionProjection() output:
// context edits applied) into the serializer's plain entry shapes. Summary
// roles carry their text in a `summary` field; custom_message entries arrive
// as role "custom" (the user-role conversion lives in the SDK's convertToLlm,
// which this module does not call), so they map to user entries. Unknown
// roles and state-only messages are skipped.
export function entriesFromAgentMessages(messages: unknown[]): ContextEntryLike[] {
  const entries: ContextEntryLike[] = [];
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const message = raw as Record<string, unknown>;
    const role = typeof message.role === "string" ? message.role : "";
    if (role === "compactionSummary" || role === "branchSummary") {
      const summary = typeof message.summary === "string" ? message.summary : "";
      if (hasText(summary)) entries.push({ type: "compaction", summary });
      continue;
    }
    // custom_message (minion job results, custom UI posts): serialize as user
    // text per the plan; the serializer drops entries whose text is empty.
    const mappedRole = role === "custom" ? "user" : role;
    if (!mappedRole || mappedRole === "system") continue;
    if (mappedRole === "bashExecution") {
      // Direct-bash (`!`/RPC) commands reach the model as user text (the SDK's
      // convertToLlm → bashExecutionToText), so they belong in inherited
      // context too; `!!`-prefixed ones are excluded from model context.
      if (message.excludeFromContext === true) continue;
      entries.push({
        type: "message",
        message: { role: "user", content: [{ type: "text", text: bashExecutionToText(message) }] }
      });
      continue;
    }
    entries.push({
      type: "message",
      message: {
        role: mappedRole,
        content: message.content,
        ...(typeof message.toolName === "string" ? { toolName: message.toolName } : {})
      }
    });
  }
  return entries;
}

// Mirrors the SDK's bashExecutionToText + bashTruncationNote (not exported
// from the package root): the command plus its output as a fenced block,
// then cancellation, non-zero exit, and truncation notes — the truncation
// note points at the saved full output when one exists.
function bashTruncationNote(message: Record<string, unknown>): string {
  if (typeof message.fullOutputPath === "string" && message.fullOutputPath) {
    return `Output truncated. Full output: ${message.fullOutputPath}`;
  }
  if (typeof message.fullOutputError === "string" && message.fullOutputError) {
    return `Output truncated. Could not save the full output: ${message.fullOutputError}`;
  }
  return "Output truncated";
}

function bashExecutionToText(message: Record<string, unknown>): string {
  const command = typeof message.command === "string" ? message.command : "";
  const output = typeof message.output === "string" ? message.output : "";
  let text = `Ran \`${command}\`\n`;
  text += output ? `\`\`\`\n${output}\n\`\`\`` : "(no output)";
  if (message.cancelled === true) text += "\n\n(command cancelled)";
  else if (typeof message.exitCode === "number" && message.exitCode !== 0) {
    text += `\n\nCommand exited with code ${message.exitCode}`;
  }
  if (message.truncated === true) text += `\n\n[${bashTruncationNote(message)}]`;
  return text;
}

export function combineInheritedContext(inherited: string, agentContext?: string): string {
  const inheritedText =
    !hasText(inherited) || inherited.trim() === NO_PRIOR_CONTEXT ? undefined : inherited;
  const agentText = hasText(agentContext) ? agentContext : undefined;
  if (!inheritedText) return agentText ?? NO_PRIOR_CONTEXT;
  if (!agentText) return inheritedText;
  return `${inheritedText}\n\n${AGENT_CONTEXT_LABEL}\n${agentText}`;
}
