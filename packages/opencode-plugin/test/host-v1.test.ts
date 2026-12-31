// OpenCode 1.x adapter, driven by events recorded from OpenCode 1.19.5 (fixtures/v1-*.jsonl).
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { fixture, isolate, makeRepo, readFlag, readState, replayV1 } from "./helpers.ts";

isolate();
const { server } = await import("../v1.ts");
const { setup } = await import("../v2.ts");

const ROOT = "ses_e4f3cfd27ffet1AFg2UxQvFgWQ";
const CHILD = "ses_e4f3cea34ffergVe6mD5aCKqCL";
const MARKER = "Impacted by AI (Agent mode: opencode/build | Model: claude-haiku-4-5 | Prompts: 1 | Sub-agents mode: explore | sub-Agent prompts: 1 | Tokens: claude-haiku-4-5: 8k in/358 out (8k cached))";

test("recorded 1.19.5 run: one prompt, root tokens only, subagent counted once", async () => {
    const { root, gitDir } = makeRepo();
    await replayV1(server, fixture("v1-subagent.jsonl", root), root);
    assert.equal(readFlag(gitDir)?.split("\n")[0], MARKER);
    const s = readState(gitDir);
    // Root messages only (the explore child's 2 messages are excluded); each snapshot arrived twice.
    assert.deepEqual(s.tokensByModel["claude-haiku-4-5"], { inputTokens: 8063, outputTokens: 358, cachedTokens: 8053, reasoningTokens: 0 });
    assert.equal(s.promptCount, 1);
    assert.equal(s.subagentCount, 1);
});

test("replaying the same events twice adds nothing (no double count)", async () => {
    const { root, gitDir } = makeRepo();
    const lines = fixture("v1-subagent.jsonl", root);
    const usage = lines.filter(l => l.kind === "event" && l.data.type === "message.updated");
    await replayV1(server, [...lines, ...usage], root);
    assert.equal(readState(gitDir).tokensByModel["claude-haiku-4-5"].inputTokens, 8063);
});

test("host restart: sessions never announced are classified via client.session.get", async () => {
    const { root, gitDir } = makeRepo();
    const lines = fixture("v1-subagent.jsonl", root).filter(l => !(l.kind === "event" && l.data.type === "session.created"));
    // Shape recorded from client.session.get on 1.19.5: fixtures/v1-session-get.jsonl
    const got = fixture("v1-session-get.jsonl", root)[0].d.data;
    // The recorded child only read the repo dir; also let it write a file (recorded write shape) so a
    // misclassified child would flush its prompt and tokens into the repo.
    const write = lines.find(l => l.kind === "tool.execute.after" && l.data.input.tool === "write");
    lines.push({ ...write, data: { ...write.data, input: { ...write.data.input, sessionID: CHILD } } });
    await replayV1(server, lines, root, { [CHILD]: { ...got, id: CHILD, parentID: ROOT } });
    const s = readState(gitDir);
    assert.equal(s.promptCount, 1, "child prompt must not count as a root prompt");
    assert.equal(s.tokensByModel["claude-haiku-4-5"].inputTokens, 8063, "child tokens must not be added");
});

test("commit before the first reply finishes: model comes from chat.message output (1.19 shape)", async () => {
    const { root, gitDir } = makeRepo();
    const lines = fixture("v1-subagent.jsonl", root);
    const firstTool = lines.findIndex(l => l.kind === "tool.execute.after");
    await replayV1(server, lines.slice(0, firstTool + 1), root);
    assert.deepEqual(readState(gitDir).models, ["claude-haiku-4-5"]);
    assert.deepEqual(readState(gitDir).mainAgentTypes, ["opencode/build"]);
});

test("1.19's partial setup() call next to server() is a no-op", async () => {
    let subscribed = false;
    const partial = { options: {}, agent: {}, aisdk: {}, catalog: {}, command: {}, integration: {}, plugin: {}, reference: {}, skill: {} };
    assert.equal(setup(partial), undefined);
    // Even a full context must not start a second tracker while server() is active in this process.
    const full = { location: { directory: "/x" }, event: { subscribe: () => { subscribed = true; return (async function* () {})(); } } };
    assert.equal(setup(full), undefined);
    assert.equal(subscribed, false);
});

test("a throwing host client never reaches the host and is logged once", async () => {
    const { root } = makeRepo();
    const logs: string[] = [];
    const hooks = await server({ directory: root, worktree: root, client: { app: { log: async ({ body }: { body: { message: string } }) => { logs.push(body.message); } } } });
    const bad = { type: "message.updated", properties: { info: { role: "assistant", finish: "stop", sessionID: "s", get id(): string { throw new Error("boom"); } } } };
    await hooks.event({ event: bad });
    await hooks.event({ event: bad });
    assert.equal(logs.filter(m => m.includes("boom")).length, 1);
});
