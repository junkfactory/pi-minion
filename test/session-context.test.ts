import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_INHERITED_CONTEXT_BYTES,
  MAX_TOOL_RESULT_CONTEXT_BYTES,
  combineInheritedContext,
  entriesFromAgentMessages,
  serializeInheritedContext,
  type ContextEntryLike
} from "../src/session-context.js";

const user = (content: unknown): ContextEntryLike => ({
  type: "message",
  message: { role: "user", content }
});

const assistant = (content: unknown): ContextEntryLike => ({
  type: "message",
  message: { role: "assistant", content }
});

const toolResult = (content: unknown, toolName = "bash"): ContextEntryLike => ({
  type: "message",
  message: { role: "toolResult", content, toolName }
});

const compaction = (summary: string): ContextEntryLike => ({
  type: "compaction",
  summary
});

describe("entriesFromAgentMessages", () => {
  it("maps model-visible agent messages into serializer entry shapes", () => {
    const messages = [
      { role: "compactionSummary", summary: "User discussed X, Y, Z." },
      { role: "user", content: "Hello" },
      { role: "assistant", content: [{ type: "text", text: "Hi!" }] },
      { role: "toolResult", content: [{ type: "text", text: "output" }], toolName: "bash" }
    ];
    assert.deepEqual(entriesFromAgentMessages(messages), [
      { type: "compaction", summary: "User discussed X, Y, Z." },
      { type: "message", message: { role: "user", content: "Hello" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Hi!" }] } },
      {
        type: "message",
        message: { role: "toolResult", content: [{ type: "text", text: "output" }], toolName: "bash" }
      }
    ]);
  });

  it("maps custom_message results (role custom) to user entries", () => {
    assert.deepEqual(entriesFromAgentMessages([{ role: "custom", content: "Review result: LGTM" }]), [
      { type: "message", message: { role: "user", content: "Review result: LGTM" } }
    ]);
  });

  it("maps branch summaries like compactions and skips system messages", () => {
    const messages = [
      { role: "branchSummary", summary: "Earlier branch work." },
      { role: "system", content: "system prompt" }
    ];
    assert.deepEqual(entriesFromAgentMessages(messages), [
      { type: "compaction", summary: "Earlier branch work." }
    ]);
  });

  it("maps direct-bash executions to user text like the SDK does", () => {
    assert.deepEqual(
      entriesFromAgentMessages([
        { role: "bashExecution", command: "jj status", output: "working copy clean", exitCode: 0 },
        {
          role: "bashExecution",
          command: "make test",
          output: "",
          exitCode: 2,
          truncated: true,
          fullOutputPath: "/tmp/full.txt"
        },
        { role: "bashExecution", command: "save fail", output: "", truncated: true, fullOutputError: "disk full" },
        { role: "bashExecution", command: "tail -f log", output: "", truncated: true },
        { role: "bashExecution", command: "sleep 5", output: "", cancelled: true },
        { role: "bashExecution", command: "!! secret cmd", output: "", excludeFromContext: true }
      ]),
      [
        {
          type: "message",
          message: {
            role: "user",
            content: [{ type: "text", text: "Ran \`jj status\`\n```\nworking copy clean\n```" }]
          }
        },
        {
          type: "message",
          message: {
            role: "user",
            content: [
              {
                type: "text",
                text: "Ran \`make test\`\n(no output)\n\nCommand exited with code 2\n\n[Output truncated. Full output: /tmp/full.txt]"
              }
            ]
          }
        },
        {
          type: "message",
          message: {
            role: "user",
            content: [
              {
                type: "text",
                text: "Ran \`save fail\`\n(no output)\n\n[Output truncated. Could not save the full output: disk full]"
              }
            ]
          }
        },
        {
          type: "message",
          message: {
            role: "user",
            content: [{ type: "text", text: "Ran \`tail -f log\`\n(no output)\n\n[Output truncated]" }]
          }
        },
        {
          type: "message",
          message: {
            role: "user",
            content: [{ type: "text", text: "Ran \`sleep 5\`\n(no output)\n\n(command cancelled)" }]
          }
        }
      ]
    );
  });

  it("drops summary roles with empty text and non-object entries", () => {
    assert.deepEqual(
      entriesFromAgentMessages([{ role: "compactionSummary", summary: "   " }, "junk", null]),
      []
    );
  });

  it("feeds the serializer end to end: custom-message turns survive as user text", () => {
    const messages = [
      { role: "compactionSummary", summary: "Prior work summary." },
      { role: "user", content: "Run the review" },
      { role: "custom", content: "Review result: LGTM" }
    ];
    const serialized = serializeInheritedContext(
      2,
      entriesFromAgentMessages(messages)
    );
    assert.match(serialized, /Compaction summary of the earlier conversation:/);
    assert.match(serialized, /User:\nReview result: LGTM/);
  });
});

describe("serializeInheritedContext", () => {
  it("serializes full context in order and skips system and non-message entries", () => {
    const entries: ContextEntryLike[] = [
      { type: "message", message: { role: "system", content: "secret system prompt" } },
      { type: "custom", message: { role: "user", content: "not a message entry" } },
      user("Hello"),
      assistant([
        { type: "thinking", thinking: "hidden" },
        { type: "text", text: "Hi!" },
        { type: "text", text: "Working." },
        { type: "toolCall", name: "bash" }
      ]),
      user([{ type: "text", text: "Run it" }, { type: "image", data: "x" }]),
      toolResult([{ type: "text", text: "output" }]),
      assistant("Done")
    ];
    assert.equal(
      serializeInheritedContext(true, entries),
      "User:\nHello\n\n" +
        "Assistant:\nHi!\n\nWorking.\n\n[tool call: bash]\n\n" +
        "User:\nRun it\n\n" +
        "Tool result (bash):\noutput\n\n" +
        "Assistant:\nDone"
    );
  });

  it("accepts toolName on the entry itself as a fallback", () => {
    const entry: ContextEntryLike = {
      type: "message",
      message: { role: "toolResult", content: "out" },
      toolName: "read"
    };
    assert.equal(serializeInheritedContext(true, [entry]), "Tool result (read):\nout");
  });

  it("keeps the last N user turns and the agent output that follows each", () => {
    const entries: ContextEntryLike[] = [
      user("first"),
      assistant("r0"),
      user("second"),
      assistant([{ type: "tool_call", name: "bash" }]),
      toolResult("out"),
      user("third"),
      assistant("r2")
    ];

    assert.equal(
      serializeInheritedContext(2, entries),
      "User:\nsecond\n\n" +
        "Assistant:\n[tool call: bash]\n\n" +
        "Tool result (bash):\nout\n\n" +
        "User:\nthird\n\n" +
        "Assistant:\nr2"
    );
    assert.equal(
      serializeInheritedContext(1, entries),
      "User:\nthird\n\nAssistant:\nr2"
    );
    assert.equal(
      serializeInheritedContext(10, entries),
      "User:\nfirst\n\nAssistant:\nr0\n\n" +
        "User:\nsecond\n\nAssistant:\n[tool call: bash]\n\n" +
        "Tool result (bash):\nout\n\n" +
        "User:\nthird\n\nAssistant:\nr2"
    );
  });

  it("always prepends the compaction summary in N mode", () => {
    const entries: ContextEntryLike[] = [
      compaction("Earlier stuff"),
      user("old q"),
      assistant("old a"),
      user("new q"),
      assistant("new a")
    ];
    assert.equal(
      serializeInheritedContext(1, entries),
      "Compaction summary of the earlier conversation:\nEarlier stuff\n\n" +
        "User:\nnew q\n\nAssistant:\nnew a"
    );
    assert.equal(
      serializeInheritedContext(5, entries),
      "Compaction summary of the earlier conversation:\nEarlier stuff\n\n" +
        "User:\nold q\n\nAssistant:\nold a\n\nUser:\nnew q\n\nAssistant:\nnew a"
    );
  });

  it("returns 'No prior context.' for empty, blank, or system-only entries", () => {
    assert.equal(serializeInheritedContext(true, []), "No prior context.");
    assert.equal(
      serializeInheritedContext(true, [
        { type: "message", message: { role: "system", content: "sys" } },
        assistant([{ type: "thinking", thinking: "only thinking" }]),
        user("   ")
      ]),
      "No prior context."
    );
    assert.equal(
      serializeInheritedContext(3, [
        { type: "message", message: { role: "system", content: "sys" } }
      ]),
      "No prior context."
    );
  });

  it("head-truncates each tool result at 2 KiB with a trailing marker", () => {
    const content = "a".repeat(MAX_TOOL_RESULT_CONTEXT_BYTES + 500);
    assert.equal(
      serializeInheritedContext(true, [toolResult(content)]),
      `Tool result (bash):\n${"a".repeat(MAX_TOOL_RESULT_CONTEXT_BYTES)}\n[... truncated]`
    );
  });

  it("does not split a multi-byte character when truncating tool results", () => {
    const content = `${"a".repeat(MAX_TOOL_RESULT_CONTEXT_BYTES - 1)}éz`;
    assert.equal(
      serializeInheritedContext(true, [toolResult(content)]),
      `Tool result (bash):\n${"a".repeat(MAX_TOOL_RESULT_CONTEXT_BYTES - 1)}\n[... truncated]`
    );
  });

  it("caps the total result with a 384 KiB head, 128 KiB tail, and omission notice", () => {
    const content = "x".repeat(MAX_INHERITED_CONTEXT_BYTES + 50 * 1024);
    const full = `User:\n${content}`;
    const omitted = full.length - MAX_INHERITED_CONTEXT_BYTES;
    const notice = `\n\n[... ${omitted} bytes omitted ...]\n\n`;
    const result = serializeInheritedContext(true, [user(content)]);

    assert.ok(result.startsWith(full.slice(0, 384 * 1024)));
    assert.ok(result.endsWith(full.slice(-128 * 1024)));
    assert.ok(result.includes(notice));
    assert.equal(result.length, MAX_INHERITED_CONTEXT_BYTES + notice.length);
  });
});

describe("combineInheritedContext", () => {
  it("places inherited context before the labeled delegating-agent context", () => {
    assert.equal(
      combineInheritedContext("transcript", "extra instructions"),
      "transcript\n\nAdditional context from the delegating agent:\nextra instructions"
    );
  });

  it("returns inherited context alone when there is no agent context", () => {
    assert.equal(combineInheritedContext("transcript"), "transcript");
    assert.equal(combineInheritedContext("transcript", "   "), "transcript");
  });

  it("returns 'No prior context.' when both sides are empty", () => {
    assert.equal(combineInheritedContext("No prior context."), "No prior context.");
    assert.equal(combineInheritedContext("", ""), "No prior context.");
  });

  it("uses agent context alone when inherited context is the fresh-session sentinel", () => {
    assert.equal(combineInheritedContext("No prior context.", "agent only"), "agent only");
    assert.equal(combineInheritedContext("", "agent only"), "agent only");
  });
});
