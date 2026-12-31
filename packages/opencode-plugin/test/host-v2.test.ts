// OpenCode 2.x adapter, driven by events recorded from OpenCode 2.2.5 (fixtures/v2-*.jsonl).
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { fixture, isolate, makeRepo, readFlag, readState, replayV2 } from "./helpers.ts";

isolate();
const { setup } = await import("../v2.ts");
const plugin = (await import("../index.ts")).default;
const indexExports = Object.keys(await import("../index.ts"));

const CHILD = "ses_e4f1dc8b8ffenICUb8DpuBKl5D";
const ROOT = "ses_e4f1dd7dcffejL3XkmQd3QArZA";
const MARKER = "Impacted by AI (Agent mode: opencode/build | Model: claude-haiku-4-5 | Prompts: 1 | Sub-agents mode: explore | sub-Agent prompts: 1 | Tokens: claude-haiku-4-5: 7k in/261 out (7k cached))";

test("recorded 2.2.5 run: root never announced, relative tool path, subagent tool", async () => {
    const { root, gitDir } = makeRepo();
    await replayV2(setup, fixture("v2-subagent.jsonl", root), root);
    assert.equal(readFlag(gitDir)?.split("\n")[0], MARKER);
    const s = readState(gitDir);
    assert.deepEqual(s.tokensByModel["claude-haiku-4-5"], { inputTokens: 6793, outputTokens: 261, cachedTokens: 6783, reasoningTokens: 0 });
    assert.equal(s.promptCount, 1, "the child's 'You are a subagent' inbox item is not a user prompt of the root");
});

test("child seen only mid-stream is classified via ctx.session.get", async () => {
    const { root, gitDir } = makeRepo();
    const lines = fixture("v2-subagent.jsonl", root).filter(l => !(l.kind === "event" && l.data.type === "session.created"));
    // Shape recorded from ctx.session.get on 2.2.5: fixtures/v2-session-get.jsonl
    const got = fixture("v2-session-get.jsonl", root)[0].d.r;
    const write = lines.find(l => l.kind === "tool.execute.after" && l.data.tool === "write");
    lines.push({ ...write, data: { ...write.data, sessionID: CHILD } });
    await replayV2(setup, lines, root, { [CHILD]: { ...got, id: CHILD, parentID: ROOT } });
    const s = readState(gitDir);
    assert.equal(s.promptCount, 1);
    assert.equal(s.tokensByModel["claude-haiku-4-5"].inputTokens, 6793);
});

test("inbox items that are not user prompts are not counted", async () => {
    const { root, gitDir } = makeRepo();
    const lines = fixture("v2-subagent.jsonl", root);
    const i = lines.findIndex(l => l.kind === "event" && l.data.type === "session.inbox.enqueued");
    const other = structuredClone(lines[i]);
    other.data.data.item.type = "notice";
    lines.splice(i + 1, 0, other);
    await replayV2(setup, lines, root);
    assert.equal(readState(gitDir).promptCount, 1);
});

test("a step.ended delivered twice counts once", async () => {
    const { root, gitDir } = makeRepo();
    const lines = fixture("v2-subagent.jsonl", root);
    const ends = lines.filter(l => l.kind === "event" && l.data.type === "session.step.ended");
    await replayV2(setup, [...lines, ...ends], root);
    assert.equal(readState(gitDir).tokensByModel["claude-haiku-4-5"].outputTokens, 261);
});

test("one failing event does not stop the subscription", async () => {
    const { root, gitDir } = makeRepo();
    const lines = fixture("v2-subagent.jsonl", root);
    const poison = { kind: "event", data: { type: "session.step.ended", data: { sessionID: ROOT, get assistantMessageID(): string { throw new Error("boom"); } } } };
    await replayV2(setup, [poison, ...lines], root);
    assert.equal(readState(gitDir).promptCount, 1);
});

test("listed twice (plugin + plugins): a second setup for the same location is a no-op", async () => {
    const { root, gitDir } = makeRepo();
    let second = 0;
    await replayV2((ctx) => {
        const cleanup = setup(ctx);
        setup({ ...ctx, event: { subscribe: () => { second++; return (async function* () {})(); } } });
        return cleanup;
    }, fixture("v2-subagent.jsonl", root), root);
    assert.equal(second, 0);
    assert.equal(readState(gitDir).promptCount, 1);
});

test("module shape: one default export with id, server and setup", () => {
    assert.deepEqual(indexExports, ["default"]);
    assert.equal(plugin.id, "ai-contribution-tracker");
    assert.equal(typeof plugin.server, "function");
    assert.equal(typeof plugin.setup, "function");
});

test("OmO limited mode on OpenCode 2 (its setup only logs) does not affect ours", async () => {
    const { root, gitDir } = makeRepo();
    // oh-my-openagent's 2.x entry (packages/omo-opencode/src/opencode-v2/server-entry.ts) is a logging no-op.
    const omoSetup = () => { console.log("[opencode-v2] loaded without the V1 runtime"); };
    await replayV2((ctx) => { omoSetup(); return setup(ctx); }, fixture("v2-subagent.jsonl", root), root);
    assert.equal(readFlag(gitDir)?.split("\n")[0], MARKER);
});
