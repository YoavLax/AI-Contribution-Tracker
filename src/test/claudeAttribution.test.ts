/**
 * Claude Code session attribution.
 *
 * Covers commits made by Claude (CLAUDECODE=1 + CLAUDE_CODE_SESSION_ID in the
 * git hook's environment): stats come from the session's transcripts (main +
 * sub-agents + nested Copilot CLI), scoped by a per-session watermark so every
 * token is counted exactly once regardless of which repo/worktree is committed to.
 *
 * Fully hermetic: Claude/Copilot roots and the tracker data dir point at temp dirs.
 */
import * as assert from "assert";
import { execFileSync } from "child_process";
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
    dispatch,
    extractFromClaudeTranscript,
    getFlagPath,
    getPendingStateDir,
    getStatePath,
    loadState,
    saveState,
    type HookInput,
} from "../hook-handler";
import { loadSessionRecord } from "../claude-session";

suite("Claude session attribution", function () {
    this.timeout(20_000);

const SID = "11111111-2222-4333-8444-555555555555";
const COPILOT_SID = "c0c0c0c0-1111-4222-8333-444444444444";
const OPUS = "claude-opus-5-5";
const HAIKU = "claude-haiku-4-5";

const ENV_KEYS = [
    "COPILOT_CLI",     "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CONFIG_DIR",
    "AI_TRACKER_DATA_DIR", "AI_TRACKER_COPILOT_DIR", "HERMES_AGENT", "AI_AGENT",
] as const;
let savedEnv: Record<string, string | undefined> = {};
let root = "";
let claudeDir = "";
let copilotDir = "";
let dataDir = "";

setup(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    root = fs.mkdtempSync(path.join(os.tmpdir(), "aitrack-claude-"));
    claudeDir = path.join(root, "claude-config");
    copilotDir = path.join(root, "copilot-home");
    dataDir = path.join(root, "data");
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.AI_TRACKER_COPILOT_DIR = copilotDir;
    process.env.AI_TRACKER_DATA_DIR = dataDir;
    delete process.env.CLAUDECODE;
    delete process.env.COPILOT_CLI;
    delete process.env.HERMES_AGENT;
    delete process.env.AI_AGENT;
    delete process.env.CLAUDE_CODE_SESSION_ID;
});

teardown(async () => {
    for (const k of ENV_KEYS) {
        if (savedEnv[k] === undefined) { delete process.env[k]; } else { process.env[k] = savedEnv[k]; }
    }
    // Not rmSync: on Windows it cannot delete git's read-only objects.
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 });
});

// ─── Fixture helpers (real Claude Code JSONL shapes) ────────────────────────

type Entry = Record<string, unknown>;

function at(offsetMs: number): string {
    return new Date(Date.now() + offsetMs).toISOString();
}

function sleep(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function base(timestamp: string, extra: Entry = {}): Entry {
    return {
        parentUuid: null, isSidechain: false, userType: "external", entrypoint: "cli",
        cwd: "/work/repo-a", sessionId: SID, version: "2.1.0", gitBranch: "main",
        uuid: randomUUID(), timestamp, ...extra,
    };
}

function prompt(timestamp: string, text = "please implement the feature"): Entry {
    return base(timestamp, {
        type: "user", promptSource: "typed", turnOrigin: "human",
        message: { role: "user", content: text },
    });
}

function slashCommand(timestamp: string): Entry {
    return base(timestamp, {
        type: "user", turnOrigin: "human",
        message: { role: "user", content: "<command-message>review</command-message>\n<command-name>/review</command-name>" },
    });
}

function toolResult(timestamp: string): Entry {
    return base(timestamp, {
        type: "user", toolUseResult: { stdout: "ok" }, sourceToolAssistantUUID: randomUUID(),
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] },
    });
}

function nonPrompts(timestamp: string): Entry[] {
    return [
        base(timestamp, { type: "user", isMeta: true, message: { role: "user", content: [{ type: "text", text: "expanded skill body" }] } }),
        base(timestamp, { type: "user", isMeta: true, message: { role: "user", content: "<local-command-caveat>Caveat</local-command-caveat>" } }),
        base(timestamp, { type: "user", message: { role: "user", content: "<command-name>/model</command-name>\n<command-message>model</command-message>" } }),
        base(timestamp, { type: "user", message: { role: "user", content: "<local-command-stdout>Set model</local-command-stdout>" } }),
        base(timestamp, { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }),
        base(timestamp, { type: "user", promptSource: "system", turnOrigin: "task_notification", message: { role: "user", content: "<task-notification>done</task-notification>" } }),
        base(timestamp, { type: "user", message: { role: "user", content: "<bash-input>ls</bash-input>" } }),
        base(timestamp, { type: "user", isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: "user", content: "This session is being continued" } }),
    ];
}

interface Usage { input: number; output: number; creation?: number; read?: number }

/** One assistant API message; Claude writes one line per content block with the SAME id + usage. */
function assistant(timestamp: string, model: string, usage: Usage, id: string, blocks = 1, extra: Entry = {}): Entry[] {
    const message = (block: number): Entry => ({
        id, model, role: "assistant", type: "message",
        content: [{ type: block === 0 ? "text" : "tool_use", text: "..." }],
        usage: {
            input_tokens: usage.input, output_tokens: usage.output,
            cache_creation_input_tokens: usage.creation ?? 0, cache_read_input_tokens: usage.read ?? 0,
        },
    });
    return Array.from({ length: blocks }, (_, i) =>
        base(timestamp, { type: "assistant", requestId: `req_${id}`, message: message(i), ...extra }));
}

function projectDir(name = "-work-repo-a"): string {
    const dir = path.join(claudeDir, "projects", name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function writeJsonl(file: string, entries: Entry[], append = false): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const body = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
    if (append) { fs.appendFileSync(file, body); } else { fs.writeFileSync(file, body); }
}

function mainTranscript(entries: Entry[], append = false, project = "-work-repo-a"): string {
    const file = path.join(projectDir(project), `${SID}.jsonl`);
    writeJsonl(file, entries, append);
    return file;
}

function subagentTranscript(agentId: string, agentType: string, entries: Entry[], project = "-work-repo-a"): void {
    const dir = path.join(projectDir(project), SID, "subagents");
    writeJsonl(path.join(dir, `agent-${agentId}.jsonl`),
        entries.map((e) => ({ ...e, isSidechain: true, agentId })));
    fs.writeFileSync(path.join(dir, `agent-${agentId}.meta.json`),
        JSON.stringify({ agentType, description: "task", toolUseId: "toolu_x" }));
}

/** Batch used by most tests: 3 human prompts, 2 billable assistant messages (one multi-line). */
function standardSession(offset = -60_000): Entry[] {
    return [
        prompt(at(offset)),
        ...assistant(at(offset + 1000), OPUS, { input: 10, output: 500, creation: 1000, read: 50_000 }, "msg_1", 3),
        toolResult(at(offset + 2000)),
        ...assistant(at(offset + 3000), OPUS, { input: 5, output: 1500, creation: 2000, read: 60_000 }, "msg_2"),
        ...nonPrompts(at(offset + 4000)),
        prompt(at(offset + 5000), "and add tests"),
        slashCommand(at(offset + 6000)),
        ...assistant(at(offset + 7000), "<synthetic>", { input: 0, output: 0 }, "msg_syn"),
    ];
}
const STANDARD_MARKER =
    `Impacted by AI (Agent mode: claude | Model: ${OPUS} | Prompts: 3 | Tokens: ${OPUS}: 113k in/2k out (110k cached))`;

function git(cwd: string, args: string[]): string {
    return execFileSync("git", args, {
        cwd, encoding: "utf8", input: "",
        env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
}

function makeRepo(name: string): { repo: string; gitDir: string } {
    const repo = path.join(root, name);
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "t@t.co"]);
    git(repo, ["config", "user.name", "test"]);
    return { repo, gitDir: path.join(repo, ".git") };
}

function setClaudeEnv(sessionId = SID): void {
    process.env.CLAUDECODE = "1";
    process.env.CLAUDE_CODE_SESSION_ID = sessionId;
}

/** Run CommitMsg exactly like the git hook, then consume the flag + state like the shell does. */
function commit(gitDir: string, extra: Partial<HookInput> = {}): string | null {
    dispatch({ hookEventName: "CommitMsg", cwd: ".", gitDir, timestamp: at(0), ...extra } as HookInput);
    const flag = getFlagPath(gitDir);
    const marker = fs.existsSync(flag) ? fs.readFileSync(flag, "utf8") : null;
    fs.rmSync(flag, { force: true });
    fs.rmSync(getStatePath(gitDir), { force: true });
    return marker;
}

// ─── T1: cross-repo attribution ─────────────────────────────────────────────

test("Claude commit in repo B is attributed from the session transcript of repo A", () => {
    mainTranscript(standardSession());
    makeRepo("repo-a");
    const b = makeRepo("repo-b");
    setClaudeEnv();

    assert.strictEqual(commit(b.gitDir), STANDARD_MARKER);
});

test("Claude hook events only record session->repo, never counters", () => {
    const transcriptPath = mainTranscript(standardSession());
    const a = makeRepo("repo-a");
    const claudeEvent = { cwd: a.repo, session_id: SID, transcript_path: transcriptPath, timestamp: at(0) };

    dispatch({ ...claudeEvent, hookEventName: "SessionStart", source: "startup" } as HookInput);
    dispatch({ ...claudeEvent, hookEventName: "UserPromptSubmit", prompt: "do it" } as HookInput);
    dispatch({ ...claudeEvent, hookEventName: "SubagentStart", agent_type: "Explore" } as HookInput);
    dispatch({ ...claudeEvent, hookEventName: "Stop" } as HookInput);
    // A second (duplicate) handler firing the same events must not change anything.
    dispatch({ ...claudeEvent, hookEventName: "UserPromptSubmit", prompt: "do it" } as HookInput);

    const state = loadState(a.gitDir);
    assert.strictEqual(state.promptCount, 0);
    assert.strictEqual(state.subagentCount, 0);
    assert.deepStrictEqual(state.claudeSessionIds, [SID]);
    assert.strictEqual(fs.existsSync(getFlagPath(a.gitDir)), false);
});

test("human commit (no Claude env) falls back to sessions recorded in repo state", () => {
    const transcriptPath = mainTranscript(standardSession());
    const a = makeRepo("repo-a");
    dispatch({ hookEventName: "UserPromptSubmit", cwd: a.repo, session_id: SID, transcript_path: transcriptPath, prompt: "x", timestamp: at(0) } as HookInput);

    assert.strictEqual(commit(a.gitDir), STANDARD_MARKER);
    // The fallback read advances the same watermark: a Claude commit right after sees nothing new.
    setClaudeEnv();
    assert.strictEqual(commit(makeRepo("repo-b").gitDir), "Impacted by AI (Agent mode: claude)");
});

test("human commit with no session activity since the watermark is not attributed", () => {
    const transcriptPath = mainTranscript(standardSession());
    const a = makeRepo("repo-a");
    setClaudeEnv();
    assert.strictEqual(commit(makeRepo("repo-b").gitDir), STANDARD_MARKER);

    delete process.env.CLAUDECODE;
    delete process.env.CLAUDE_CODE_SESSION_ID;
    dispatch({ hookEventName: "Stop", cwd: a.repo, session_id: SID, transcript_path: transcriptPath, timestamp: at(0) } as HookInput);
    assert.strictEqual(commit(a.gitDir), null);
});

test("an unreadable session store never drops the attribution of a Claude commit", () => {
    mainTranscript(standardSession());
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "sessions"), "not a directory");
    setClaudeEnv();
    assert.strictEqual(commit(makeRepo("repo-b").gitDir), "Impacted by AI (Agent mode: claude)");
});

test("malformed Claude env is ignored (no injection, no attribution)", () => {
    mainTranscript(standardSession());
    const b = makeRepo("repo-b");
    setClaudeEnv(`${SID}"; rm -rf /`);
    assert.strictEqual(commit(b.gitDir), null);
    process.env.CLAUDECODE = "0";
    process.env.CLAUDE_CODE_SESSION_ID = SID;
    assert.strictEqual(commit(b.gitDir), null);
});

// ─── T2: linked worktree ────────────────────────────────────────────────────

test("commit inside a linked worktree with empty worktree state gets the full marker", () => {
    mainTranscript(standardSession());
    const main = makeRepo("repo-a");
    fs.writeFileSync(path.join(main.repo, "f.txt"), "x");
    git(main.repo, ["add", "-A"]);
    git(main.repo, ["commit", "-q", "--no-verify", "-m", "init", "-m", "Co-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>"]);
    const wt = path.join(main.repo, ".claude", "worktrees", "agent-abc");
    git(main.repo, ["worktree", "add", "-q", "-b", "agent-abc", wt]);
    const wtGitDir = git(wt, ["rev-parse", "--absolute-git-dir"]);
    assert.ok(path.normalize(wtGitDir).includes(path.join(".git", "worktrees")), String(wtGitDir));
    setClaudeEnv();

    assert.strictEqual(commit(wtGitDir), STANDARD_MARKER);
    assert.strictEqual(fs.existsSync(getFlagPath(main.gitDir)), false);
    assert.strictEqual(fs.existsSync(getStatePath(main.gitDir)), false);
});

// ─── T3: per-session watermark across repos ─────────────────────────────────

test("consecutive commits in different repos never double count", () => {
    const transcript = mainTranscript(standardSession());
    const a = makeRepo("repo-a");
    const b = makeRepo("repo-b");
    setClaudeEnv();

    assert.strictEqual(commit(a.gitDir), STANDARD_MARKER);
    const watermark = loadSessionRecord(dataDir, SID).lastConsumedAt;
    assert.strictEqual(typeof watermark, "string");

    sleep(15);
    writeJsonl(transcript, [
        prompt(at(0), "next step"),
        ...assistant(at(0), OPUS, { input: 100, output: 200 }, "msg_4", 2),
    ], true);
    sleep(15);

    assert.strictEqual(commit(b.gitDir), `Impacted by AI (Agent mode: claude | Model: ${OPUS} | Prompts: 1 | Tokens: ${OPUS}: 100 in/200 out)`);
    assert.strictEqual(loadSessionRecord(dataDir, SID).lastConsumedAt! > watermark!, true);
    // Nothing new since: still a Claude commit, so still attributed (minimal marker).
    assert.strictEqual(commit(a.gitDir), "Impacted by AI (Agent mode: claude)");
});

test("an assistant message straddling a commit is attributed once (first line wins)", () => {
    const transcript = mainTranscript([prompt(at(-5000)), ...assistant(at(-4000), OPUS, { input: 1000, output: 1000 }, "msg_x")]);
    const a = makeRepo("repo-a");
    setClaudeEnv();
    assert.ok(commit(a.gitDir)!.includes(`${OPUS}: 1k in/1k out`));

    sleep(15);
    // Later block of the SAME API message lands after the first commit.
    writeJsonl(transcript, assistant(at(0), OPUS, { input: 1000, output: 1000 }, "msg_x"), true);
    sleep(15);
    assert.strictEqual(commit(a.gitDir), "Impacted by AI (Agent mode: claude)");
});

// ─── T6: sub-agent transcripts ──────────────────────────────────────────────

test("sub-agent transcripts are counted (types from meta.json, models, merged tokens)", () => {
    mainTranscript(standardSession());
    subagentTranscript("aaa111", "Explore", [
        prompt(at(-41_000), "explore the repo"),
        ...assistant(at(-40_000), HAIKU, { input: 100, output: 300, read: 9900 }, "msg_s1", 2),
    ]);
    subagentTranscript("bbb222", "general-purpose", [
        ...assistant(at(-30_000), OPUS, { input: 1000, output: 1000 }, "msg_s2"),
    ]);
    // Activity entirely before the watermark: not part of this commit.
    subagentTranscript("ccc333", "Plan", [...assistant(at(-500_000), OPUS, { input: 7, output: 7 }, "msg_old")]);
    fs.mkdirSync(path.join(dataDir, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "sessions", `${SID}.json`), JSON.stringify({ lastConsumedAt: at(-120_000) }));
    setClaudeEnv();

    const marker = commit(makeRepo("repo-b").gitDir)!;
    assert.ok((marker).includes("Agent mode: claude"), String(marker));
    assert.ok((marker).includes(`Model: ${OPUS} |`), String(marker));
    assert.ok((marker).includes("Prompts: 3"), String(marker));
    assert.ok((marker).includes("Sub-agents mode: Explore, general-purpose |"), String(marker));
    assert.ok((marker).includes(`sub-Agent models: ${HAIKU}, ${OPUS}`), String(marker));
    assert.ok((marker).includes("sub-Agent prompts: 2"), String(marker));
    assert.ok((marker).includes(`${OPUS}: 114k in/3k out (110k cached)`), String(marker));
    assert.ok((marker).includes(`${HAIKU}: 10k in/300 out (10k cached)`), String(marker));
    assert.ok(!(marker).includes("Plan"), String(marker));
});

// ─── T7: Copilot CLI launched from inside a Claude session ─────────────────

test("nested Copilot CLI events stay out of repo/pending state and fold in as copilot-cli", () => {
    mainTranscript(standardSession());
    const a = makeRepo("repo-a");
    setClaudeEnv();

    const cli = { cwd: a.repo, sessionId: COPILOT_SID, timestamp: at(0) };
    dispatch({ ...cli, hookEventName: "SessionStart", source: "new" } as HookInput);
    dispatch({ ...cli, hookEventName: "UserPromptSubmit", prompt: "review this diff" } as HookInput);
    dispatch({ ...cli, hookEventName: "Stop" } as HookInput);
    dispatch({ ...cli, cwd: os.tmpdir(), hookEventName: "UserPromptSubmit", prompt: "again" } as HookInput);

    assert.strictEqual(fs.existsSync(getStatePath(a.gitDir)), false);
    assert.strictEqual(fs.existsSync(getStatePath(getPendingStateDir())), false);
    assert.deepStrictEqual(loadSessionRecord(dataDir, SID).copilotSessionIds, [COPILOT_SID]);

    const events = path.join(copilotDir, "session-state", COPILOT_SID, "events.jsonl");
    writeJsonl(events, [
        { type: "session.start", data: { sessionId: COPILOT_SID, producer: "copilot-agent" }, id: "e1", timestamp: at(-20_000) },
        { type: "user.message", data: { content: "review" }, id: "e2", timestamp: at(-19_000) },
        { type: "assistant.message", data: { model: "gpt-5.5", content: "..." }, id: "e3", timestamp: at(-18_000) },
        { type: "session.usage_record", data: { usage: { model: "gpt-5.5", inputTokens: 40_000, outputTokens: 2000, cacheReadTokens: 30_000, cacheWriteTokens: 0, reasoningTokens: 0 } }, id: "e4", timestamp: at(-18_000) },
        { type: "session.shutdown", data: { modelMetrics: { "gpt-5.5": { usage: { inputTokens: 40_000, outputTokens: 2000, cacheReadTokens: 30_000 } } } }, id: "e5", timestamp: at(-17_000) },
    ]);

    const marker = commit(makeRepo("repo-b").gitDir)!;
    assert.ok((marker).includes("Sub-agents mode: copilot-cli"), String(marker));
    assert.ok((marker).includes("sub-Agent models: gpt-5.5"), String(marker));
    assert.ok((marker).includes("sub-Agent prompts: 1"), String(marker));
    // usage_record is authoritative (no double count with the shutdown totals).
    assert.ok((marker).includes("gpt-5.5: 40k in/2k out (30k cached)"), String(marker));
    assert.ok((marker).includes(`${OPUS}: 113k in/2k out (110k cached)`), String(marker));
    // Finished nested sessions are dropped from the session record once consumed.
    assert.deepStrictEqual(loadSessionRecord(dataDir, SID).copilotSessionIds ?? [], []);
});

test("the same Copilot CLI events without Claude env still use repo state", () => {
    const a = makeRepo("repo-a");
    const cli = { cwd: a.repo, sessionId: COPILOT_SID, timestamp: at(0) };
    dispatch({ ...cli, hookEventName: "SessionStart", source: "new" } as HookInput);
    dispatch({ ...cli, hookEventName: "UserPromptSubmit", prompt: "hi" } as HookInput);
    const state = loadState(a.gitDir);
    assert.strictEqual(state.promptCount, 1);
    assert.ok((state.mainAgentTypes).includes("copilot"), String(state.mainAgentTypes));
});

// ─── T4/T5 (handler side): never stack, never consume on rewrites/merges ────

function seedRepoState(gitDir: string): void {
    const state = loadState(gitDir);
    saveState(gitDir, { ...state, promptCount: 2, mainAgentTypes: ["copilot"], claudeSessionIds: [SID] });
    fs.writeFileSync(getFlagPath(gitDir), "Impacted by AI (Agent mode: copilot | Prompts: 2)");
}

function expectUntouched(gitDir: string): void {
    assert.strictEqual(loadState(gitDir).promptCount, 2);
    assert.deepStrictEqual(loadState(gitDir).claudeSessionIds, [SID]);
    assert.strictEqual(fs.readFileSync(getFlagPath(gitDir), "utf8"), "Impacted by AI (Agent mode: copilot | Prompts: 2)");
    assert.strictEqual(loadSessionRecord(dataDir, SID).lastConsumedAt, undefined);
}

test("message already carrying a marker -> handler consumes nothing", () => {
    mainTranscript(standardSession());
    const a = makeRepo("repo-a");
    seedRepoState(a.gitDir);
    const msgFile = path.join(a.gitDir, "COMMIT_EDITMSG");
    fs.writeFileSync(msgFile, "fix: x\n\nimpacted BY ai (Agent mode: claude)\n");
    setClaudeEnv();

    dispatch({ hookEventName: "CommitMsg", cwd: ".", gitDir: a.gitDir, msgFile, commitSource: "message", timestamp: at(0) } as HookInput);
    expectUntouched(a.gitDir);
});

test("rebase / cherry-pick / revert / merge in progress -> handler consumes nothing", () => {
    mainTranscript(standardSession());
    const a = makeRepo("repo-a");
    setClaudeEnv();
    for (const marker of ["rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "MERGE_HEAD"]) {
        seedRepoState(a.gitDir);
        const p = path.join(a.gitDir, marker);
        if (marker.startsWith("rebase")) { fs.mkdirSync(p); } else { fs.writeFileSync(p, "deadbeef\n"); }
        dispatch({ hookEventName: "CommitMsg", cwd: ".", gitDir: a.gitDir, timestamp: at(0) } as HookInput);
        expectUntouched(a.gitDir);
        fs.rmSync(p, { recursive: true, force: true });
    }
});

test("merge commits never consume state (handler side)", () => {
    mainTranscript(standardSession());
    const a = makeRepo("repo-a");
    seedRepoState(a.gitDir);
    setClaudeEnv();
    dispatch({ hookEventName: "CommitMsg", cwd: ".", gitDir: a.gitDir, commitSource: "merge", timestamp: at(0) } as HookInput);
    expectUntouched(a.gitDir);
});

test("squash commits are normal commits", () => {
    mainTranscript(standardSession());
    const a = makeRepo("repo-a");
    setClaudeEnv();
    assert.strictEqual(commit(a.gitDir, { commitSource: "squash" }), STANDARD_MARKER);
});

// ─── T9: usage dedupe by message.id ─────────────────────────────────────────

test("extractFromClaudeTranscript dedupes repeated usage lines by message.id", () => {
    const file = mainTranscript([
        ...assistant(at(-3000), OPUS, { input: 100, output: 50, read: 1000 }, "msg_a", 4),
        ...assistant(at(-2000), OPUS, { input: 10, output: 5 }, "msg_b", 2),
    ]);
    const result = extractFromClaudeTranscript(SID, file);
    assert.strictEqual(result.tokensByModel[OPUS].inputTokens, 1100 + 10);
    assert.strictEqual(result.tokensByModel[OPUS].outputTokens, 55);
    assert.strictEqual(result.tokensByModel[OPUS].cachedTokens, 1000);
});

test("commit-time totals dedupe by message.id across main + sub-agent files", () => {
    mainTranscript([prompt(at(-9000)), ...assistant(at(-8000), OPUS, { input: 2000, output: 2000 }, "msg_dup", 5)]);
    setClaudeEnv();
    assert.strictEqual(commit(makeRepo("repo-b").gitDir), 
        `Impacted by AI (Agent mode: claude | Model: ${OPUS} | Prompts: 1 | Tokens: ${OPUS}: 2k in/2k out)`);
});

test("transcripts of a session found in several project dirs are all read, once", () => {
    mainTranscript([prompt(at(-9000)), ...assistant(at(-8000), OPUS, { input: 1000, output: 1000 }, "msg_p1")], false, "-work-repo-a");
    mainTranscript([prompt(at(-7000)), ...assistant(at(-6000), OPUS, { input: 1000, output: 1000 }, "msg_p2")], false, "-work-repo-c");
    setClaudeEnv();
    assert.strictEqual(commit(makeRepo("repo-b").gitDir), 
        `Impacted by AI (Agent mode: claude | Model: ${OPUS} | Prompts: 2 | Tokens: ${OPUS}: 2k in/2k out)`);
});
});
