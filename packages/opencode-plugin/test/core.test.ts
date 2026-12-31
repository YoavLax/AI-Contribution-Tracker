// Core aggregation edge cases (design section 3 of tasks/multi-host-TASKS.md).
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawn } from "node:child_process";
import { git, isolate, makeRepo, readFlag, readState } from "./helpers.ts";
import { createTracker, getConsumedPath, getStatePath, guard, loadState } from "../core.ts";

isolate();
const quiet = () => {};
const tracker = (cwd: string, host = "opencode", log = quiet) => createTracker({ host, cwd, log });
const T = (input: number, output: number, read = 0) => ({ input, output, reasoning: 0, cache: { read, write: 0 } });

test("usage snapshot that dips and recovers counts the high-water mark once", () => {
    const { root, gitDir } = makeRepo();
    const t = tracker(root);
    t.session("s", {});
    t.tool("s", { filePath: path.join(root, "a.txt") }, undefined);
    t.usage("s", "m1", "x", T(100, 10));
    t.usage("s", "m1", "x", T(80, 10));
    t.usage("s", "m1", "x", T(100, 10));
    t.usage("s", "m2", "x", T(5, 1));
    assert.deepEqual(readState(gitDir).tokensByModel.x, { inputTokens: 105, outputTokens: 11, cachedTokens: 0, reasoningTokens: 0 });
});

test("missing usage is reported as unknown, never as zero", () => {
    const { root, gitDir } = makeRepo();
    const t = tracker(root);
    t.tool("s", { filePath: path.join(root, "a.txt") }, undefined);
    t.usage("s", "m1", "gpt-x", null);
    t.usage("s", "m2", undefined, T(1000, 2000));
    const flag = readFlag(gitDir)!;
    assert.match(flag, /Tokens: unknown: 1k in\/2k out \| gpt-x: unknown tokens\)/);
    assert.doesNotMatch(flag, /gpt-x: 0/);
});

test("subagent prompts and tokens are not added to the root", () => {
    const { root, gitDir } = makeRepo();
    const t = tracker(root);
    t.session("root", { agent: "build" });
    t.session("child", { parentID: "root", agent: "explore" });
    t.tool("root", { filePath: path.join(root, "a") }, undefined);
    t.prompt("root", { model: "m" });
    t.tool("root", {}, "explore");
    t.tool("child", { filePath: path.join(root, "b") }, undefined);
    t.prompt("child", { model: "m" });
    t.usage("child", "c1", "m", T(500, 50));
    const s = readState(gitDir);
    assert.equal(s.promptCount, 1);
    assert.equal(s.subagentCount, 1);
    assert.deepEqual(s.tokensByModel, {});
});

test("a subagent spawning its own subagent does not add to sub-Agent prompts", () => {
    const { root, gitDir } = makeRepo();
    const t = tracker(root);
    t.session("root", { agent: "build" });
    t.session("child", { parentID: "root", agent: "explore" });
    t.tool("root", { filePath: path.join(root, "a") }, "explore");
    t.tool("child", { filePath: path.join(root, "b") }, "general");
    assert.equal(readState(gitDir).subagentCount, 1);
});

test("a subagent spawned before any file touch is counted once the repo is known", () => {
    const { root, gitDir } = makeRepo();
    const t = tracker(root);
    t.session("root", { agent: "build" });
    t.prompt("root", {});
    t.tool("root", { prompt: "do it" }, "quick");
    t.tool("root", { filePath: path.join(root, "a") }, undefined);
    const s = readState(gitDir);
    assert.equal(s.subagentCount, 1);
    assert.deepEqual(s.subagentTypes, ["quick"]);
});

test("unknown subagent type 'task' gives way to a concrete type, in either order", () => {
    for (const childFirst of [true, false]) {
        const { root, gitDir } = makeRepo();
        const omoRoot = tracker(root, "omo"), omoChild = tracker(root, "omo");
        omoChild.session("c", { parentID: "r", isSubagent: true, agent: "task", rootAgent: "main" });
        const child = () => omoChild.tool("c", { path: path.join(root, "sub.txt") }, undefined);
        if (childFirst) {child();}
        omoRoot.tool("r", { path: path.join(root, "main.txt") }, "quick");
        if (!childFirst) {child();}
        assert.deepEqual(readState(gitDir).subagentTypes, ["quick"], `childFirst=${childFirst}`);
    }
});

test("subagent working in another repo stamps root agent + subagent type there", () => {
    const a = makeRepo(), b = makeRepo();
    const t = tracker(a.root);
    t.session("root", { agent: "build" });
    t.session("child", { parentID: "root", agent: "explore" });
    t.tool("root", { filePath: path.join(a.root, "x") }, undefined);
    t.tool("child", { filePath: path.join(b.root, "y") }, undefined);
    assert.match(readFlag(b.gitDir)!, /^Impacted by AI \(Agent mode: opencode\/build \| Sub-agents mode: explore\)/);
});

test("prompts before any repo path are buffered, then flushed to the touched repo only", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "act-norepo-"));
    const { root, gitDir } = makeRepo();
    const t = tracker(outside);
    t.prompt("s", { agent: "build", model: "m" });
    t.tool("s", { filePath: path.join(outside, "f") }, undefined);
    assert.equal(fs.existsSync(path.join(outside, ".git")), false);
    t.tool("s", { workdir: root }, undefined);
    assert.equal(readState(gitDir).promptCount, 1);
});

test("worktree: state goes to the worktree's own git dir", () => {
    const { root } = makeRepo();
    const wt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "act-wt-")), "wt");
    git(root, "worktree", "add", "-q", wt);
    const t = tracker(wt);
    t.tool("s", { filePath: path.join(wt, "f") }, undefined);
    t.prompt("s", {});
    const wtGitDir = fs.realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
    assert.equal(readState(wtGitDir).promptCount, 1);
    assert.equal(fs.existsSync(getStatePath(path.join(root, ".git"))), false);
});

test("repo removed mid-session: next file touch re-resolves", () => {
    const a = makeRepo(), b = makeRepo();
    const t = tracker(a.root);
    t.tool("s", { filePath: path.join(a.root, "f") }, undefined);
    fs.rmSync(a.root, { recursive: true, force: true });
    t.tool("s", { filePath: path.join(b.root, "f") }, undefined);
    t.prompt("s", {});
    assert.equal(readState(b.gitDir).promptCount, 1);
});

test("after a commit (consumed) chatter is buffered and another host's new state survives", () => {
    const { root, gitDir } = makeRepo();
    const t = tracker(root);
    t.tool("s", { filePath: path.join(root, "f") }, undefined);
    t.prompt("s", {});
    fs.writeFileSync(getConsumedPath(gitDir), "");
    fs.writeFileSync(getStatePath(gitDir), JSON.stringify({ promptCount: 5, mainAgentTypes: ["omo/main"] }));
    t.prompt("s", {});
    t.usage("s", "after-commit", "m", T(900, 90));
    assert.equal(readState(gitDir).promptCount, 5, "consumed must neither write nor delete");
    t.tool("s", { filePath: path.join(root, "g") }, undefined);
    assert.equal(readState(gitDir).promptCount, 6, "touching a file resumes and flushes the buffered prompt");
    assert.equal(readState(gitDir).tokensByModel.m, undefined, "usage finishing after the commit is not carried into the next one");
});

test("two hosts on one repo: both agent modes, prompts summed", () => {
    const { root, gitDir } = makeRepo();
    const oc = tracker(root, "opencode"), omo = tracker(root, "omo");
    oc.tool("a", { filePath: path.join(root, "f") }, undefined);
    omo.tool("b", { path: path.join(root, "g") }, undefined);
    oc.prompt("a", { agent: "build" });
    omo.prompt("b", { agent: "main" });
    oc.prompt("a", { agent: "build" });
    const s = readState(gitDir);
    assert.equal(s.promptCount, 3);
    assert.deepEqual(s.mainAgentTypes.sort(), ["omo/main", "opencode/build"]);
});

test("agent name learned after the first prompt replaces the placeholder", () => {
    const { root, gitDir } = makeRepo();
    const t = tracker(root);
    t.tool("s", { filePath: path.join(root, "f") }, undefined);
    t.prompt("s", {});
    t.agent("s", "build");
    assert.deepEqual(readState(gitDir).mainAgentTypes, ["opencode/build"]);
});

test("corrupted state file: start fresh and log once", () => {
    const { gitDir } = makeRepo();
    fs.writeFileSync(getStatePath(gitDir), "{not json");
    const logs: string[] = [];
    assert.equal(loadState(gitDir, m => logs.push(m)).promptCount, 0);
    loadState(gitDir, m => logs.push(m));
    assert.equal(logs.length, 1);
});

test("guard swallows throws and logs each distinct failure once", async () => {
    const logs: string[] = [];
    const g = guard(m => logs.push(m), "x", () => { throw new Error("same"); });
    await g(); await g();
    assert.equal(logs.length, 1);
});

test("concurrent writers from several processes never expose a torn state file", async () => {
    const { root, gitDir } = makeRepo();
    const worker = `
        import { createTracker } from ${JSON.stringify(path.resolve(import.meta.dirname, "../core.ts"))};
        const t = createTracker({ host: "w", cwd: process.argv[1], log: () => {} });
        t.tool("s" + process.pid, { workdir: process.argv[1] }, undefined);
        for (let i = 0; i < 150; i++) t.usage("s" + process.pid, "k" + i, "m".repeat(2000), { input: 10, output: 1 });`;
    const procs = Array.from({ length: 4 }, () => spawn(process.execPath, ["--input-type=module", "-e", worker, root], { stdio: "ignore" }));
    const done = Promise.all(procs.map(p => new Promise(r => p.on("exit", r))));
    let finished = false, reads = 0, torn = 0;
    void done.then(() => { finished = true; });
    while (!finished) {
        try { if (fs.existsSync(getStatePath(gitDir))) { JSON.parse(fs.readFileSync(getStatePath(gitDir), "utf8")); reads++; } }
        catch { torn++; }
        await new Promise(r => setImmediate(r));
    }
    assert.ok(reads > 0);
    assert.equal(torn, 0);
    const total = readState(gitDir).tokensByModel["m".repeat(2000)].inputTokens;
    // ponytail: lost updates across processes are a documented ceiling; only bounds are asserted.
    assert.ok(total > 0 && total <= 4 * 150 * 10);
});
