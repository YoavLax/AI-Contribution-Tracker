// OmO Native extension, driven by events recorded from omo 5.1.62 (fixtures/omo-*.jsonl).
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { fixture, isolate, makeRepo, readFlag, readState, replaySenpi } from "./helpers.ts";

isolate();
const ext = (await import("../senpi.ts")).default;

const MARKER = "Impacted by AI (Agent mode: omo/main | Model: claude-haiku-4-5 | Prompts: 1 | Sub-agents mode: quick | sub-Agent prompts: 1 | Tokens: claude-haiku-4-5: 58k in/493 out (58k cached))";

test("recorded omo run: prompt, per-message usage, task subagent", async () => {
    const { root, gitDir } = makeRepo();
    await replaySenpi(ext, fixture("omo-basic.jsonl", root));
    assert.equal(readFlag(gitDir)?.split("\n")[0], MARKER);
    assert.deepEqual(readState(gitDir).tokensByModel["claude-haiku-4-5"], { inputTokens: 58036, outputTokens: 493, cachedTokens: 58020, reasoningTokens: 0 });
});

test("a task child (spawnedBy header) only attributes, never adds prompts or tokens", async () => {
    const { root, gitDir } = makeRepo();
    const lines = fixture("omo-basic.jsonl", root);
    const header = { ...lines[0].data.header, spawnedBy: { parentSessionId: "p", rootSessionId: "p", taskId: "st_1" } };
    await replaySenpi(ext, lines, { header });
    const s = readState(gitDir);
    assert.equal(s.promptCount, 0);
    assert.deepEqual(s.tokensByModel, {});
    assert.equal(readFlag(gitDir)?.split("\n")[0], "Impacted by AI (Agent mode: omo/main | Sub-agents mode: task)");
});

test("input injected by an extension or agent is not a user prompt", async () => {
    const { root, gitDir } = makeRepo();
    const lines = fixture("omo-basic.jsonl", root);
    const i = lines.findIndex(l => l.kind === "input");
    lines.splice(i + 1, 0, { ...lines[i], data: { ...lines[i].data, attribution: "agent", source: "extension" } });
    await replaySenpi(ext, lines);
    assert.equal(readState(gitDir).promptCount, 1);
});
