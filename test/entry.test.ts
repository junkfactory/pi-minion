import assert from "node:assert/strict";
import { describe, it } from "node:test";
import entry from "../extensions/index.js";
import source from "../src/pi-minion.js";
import { bindSessionApi, postToSession } from "../src/job-store.js";

describe("package entry", () => {
  it("re-exports the extension factory pi loads", () => {
    assert.equal(entry, source);
    assert.equal(typeof entry, "function");
  });
});

describe("post delivery watchdog wiring", () => {
  it("re-issues an armed post on agent_settled, and session_shutdown disarms it", async () => {
    const handlers = new Map<string, (event: any, ctx: any) => unknown>();
    const sent: any[] = [];
    const pi = {
      on: (name: string, handler: (event: any, ctx: any) => unknown) => handlers.set(name, handler),
      registerShortcut() {},
      registerEntryRenderer() {},
      registerCommand() {},
      registerTool() {},
      appendEntry() {},
      sendMessage: (message: any) => sent.push(message)
    } as any;
    source(pi);
    assert.ok(handlers.has("turn_start"));
    assert.ok(handlers.has("agent_settled"));

    const sid = "entry-wd";
    const ctx = { sessionManager: { getSessionId: () => sid, getSessionFile: () => undefined }, isIdle: () => true };
    bindSessionApi(sid, pi);
    postToSession(sid, "summary", {}, true);
    await handlers.get("agent_settled")!({}, ctx);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].details.watchdogRetry, true);

    postToSession(sid, "again", {}, true);
    await handlers.get("session_shutdown")!({ reason: "new" }, ctx);
    await handlers.get("agent_settled")!({}, ctx);
    assert.equal(sent.length, 3);
  });
});
