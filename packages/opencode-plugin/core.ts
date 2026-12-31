/**
 * AI Contribution Tracker - host-independent core.
 *
 * No host imports. Adapters (v1.ts, v2.ts, senpi.ts) translate host events into the
 * tracker calls below. State lives in the repo's git dir and is shared with the
 * VS Code extension (src/hook-handler.ts): ai-tracker-state.json + AI_IMPACT_PENDING.
 *
 * KEY DESIGN: gitDir is resolved ONLY from file paths in tool calls, never from cwd.
 * This writes to the repo the agent is actually working in, even when the host was
 * opened in a parent directory holding several repos.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "node:child_process";

export interface TokenTotals { inputTokens: number; outputTokens: number; cachedTokens: number; reasoningTokens: number; }
export interface TrackerState {
    promptCount: number; subagentCount: number; mainAgentTypes: string[]; subagentTypes: string[];
    activeSubagents: number; models: string[]; subagentModels: string[]; sessionId: string | null;
    stateCreatedAt: string; lastUpdated: string; tokensByModel: Record<string, TokenTotals>;
    /** Models whose assistant messages finished without usage data. Rendered as "unknown", never as 0. */
    unknownTokenModels?: string[];
}
/** Raw usage as reported by the host, normalized to OpenCode's field names. */
export interface RawTokens { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }
export type Log = (msg: string) => void;

// ─── Logging (fail soft, log once per distinct message) ─────
const logged = new Set<string>();
export function logOnce(log: Log, msg: string) {
    if (logged.has(msg)) {return;}
    logged.add(msg);
    try { log(`[ai-contribution-tracker] ${msg}`); } catch { /* logging must never throw */ }
}
/** Wrap a host callback: any throw is logged once and swallowed, never reaching the host. */
export function guard<A extends unknown[]>(log: Log, where: string, fn: (...a: A) => unknown): (...a: A) => Promise<void> {
    return async (...a: A) => {
        try { await fn(...a); } catch (e) { logOnce(log, `${where} failed: ${e instanceof Error ? e.message : String(e)}`); }
    };
}

// ─── Which OpenCode adapter owns this process ───────────────
// globalThis, not a module variable: a host may load the module twice.
const V1_ACTIVE = Symbol.for("ai-contribution-tracker.v1-active");
export function markV1Active() { (globalThis as Record<symbol, unknown>)[V1_ACTIVE] = true; }
export function isV1Active() { return (globalThis as Record<symbol, unknown>)[V1_ACTIVE] === true; }

// ─── Git dir resolution ─────────────────────────────────────
/** Parse a worktree/submodule `.git` file ("gitdir: <path>"); tolerates BOM, CRLF, drive letters. */
export function parseGitFile(content: string, baseDir: string, p: typeof path = path): string | null {
    const m = content.replace(/^\uFEFF/, "").match(/^gitdir:[ \t]*(.+?)[ \t]*\r?$/m);
    return m ? p.resolve(baseDir, m[1]) : null;
}
/** Directory to search for the repo from a tool's path argument (a file's parent, or a workdir itself). */
export function repoSearchDir(value: string, isDir: boolean, cwd: string, p: typeof path = path): string {
    const abs = p.resolve(cwd, value);
    return isDir ? abs : p.dirname(abs);
}
/** core.hooksPath value: forward slashes, which Git for Windows' sh handles; backslashes get mangled. */
export function gitConfigPath(dir: string): string { return dir.replace(/\\/g, "/"); }
export function findGitDir(cwd: string): string | null {
    const dotGit = path.join(cwd, ".git");
    try {
        if (fs.existsSync(dotGit)) {
            if (fs.statSync(dotGit).isDirectory()) {return dotGit;}
            const r = parseGitFile(fs.readFileSync(dotGit, "utf8"), cwd);
            if (r && fs.existsSync(r)) {return r;}
        }
    } catch { /* fall through to git */ }
    try {
        const r = path.resolve(cwd, execFileSync("git", ["rev-parse", "--git-dir"], { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim());
        if (fs.existsSync(r)) {return r;}
    } catch { /* not a repo / git missing */ }
    return null;
}

// ─── State file ─────────────────────────────────────────────
export function getStatePath(g: string) { return path.join(g, "ai-tracker-state.json"); }
export function getFlagPath(g: string) { return path.join(g, "AI_IMPACT_PENDING"); }
export function getConsumedPath(g: string) { return path.join(g, "AI_IMPACT_CONSUMED"); }

/** Write via temp file + rename so concurrent readers never see a torn file. */
export function writeFileAtomic(file: string, data: string) {
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
        fs.writeFileSync(tmp, data);
        fs.renameSync(tmp, file);
    } catch {
        // Windows: rename over a file another process holds open can fail (EPERM/EBUSY).
        try { fs.unlinkSync(tmp); } catch { /* ok */ }
        fs.writeFileSync(file, data);
    }
}

function freshState(): TrackerState {
    const now = new Date().toISOString();
    return { promptCount: 0, subagentCount: 0, mainAgentTypes: [], subagentTypes: [], activeSubagents: 0,
        models: [], subagentModels: [], sessionId: null, stateCreatedAt: now, lastUpdated: now, tokensByModel: {} };
}
export function loadState(g: string, log: Log = () => {}): TrackerState {
    const p = getStatePath(g);
    if (!fs.existsSync(p)) {return freshState();}
    try {
        const s = JSON.parse(fs.readFileSync(p, "utf8")) as TrackerState;
        if (!s || typeof s !== "object") {throw new Error("not an object");}
        s.mainAgentTypes ??= []; s.subagentTypes ??= []; s.models ??= []; s.subagentModels ??= []; s.tokensByModel ??= {};
        if (typeof s.promptCount !== "number") {s.promptCount = 0;}
        if (typeof s.subagentCount !== "number") {s.subagentCount = 0;}
        if (typeof s.activeSubagents !== "number") {s.activeSubagents = 0;}
        if (typeof s.stateCreatedAt !== "string") {s.stateCreatedAt = s.lastUpdated || new Date().toISOString();}
        return s;
    } catch (e) {
        logOnce(log, `corrupted ${p}, starting fresh (${e instanceof Error ? e.message : String(e)})`);
        return freshState();
    }
}
export function saveState(g: string, s: TrackerState) { s.lastUpdated = new Date().toISOString(); writeFileAtomic(getStatePath(g), JSON.stringify(s, null, 2)); }

// ─── Marker ─────────────────────────────────────────────────
function formatK(n: number) { return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n); }
export function buildCoAuthoredBy(s: TrackerState): string {
    const models = s.models.join(", ");
    const coAuthorName = models || s.promptCount > 0
        ? `OpenCode (${[models, s.promptCount > 0 ? `${s.promptCount}p` : ""].filter(Boolean).join(", ")})`
        : "OpenCode";
    return `Co-authored-by: ${coAuthorName} <noreply@opencode.dev>`;
}
export function formatMarker(s: TrackerState): string {
    const p: string[] = [];
    const ma = [...new Set(s.mainAgentTypes)]; if (ma.length) {p.push(`Agent mode: ${ma.join(", ")}`);}
    if (s.models.length) {p.push(`Model: ${s.models.join(", ")}`);}
    if (s.promptCount > 0) {p.push(`Prompts: ${s.promptCount}`);}
    const sa = [...new Set(s.subagentTypes)]; if (sa.length) {p.push(`Sub-agents mode: ${sa.join(", ")}`);}
    if (s.subagentCount > 0) {p.push(`sub-Agent prompts: ${s.subagentCount}`);}
    const te = Object.entries(s.tokensByModel).map(([m, t]) => {
        let r = `${m}: ${formatK(t.inputTokens)} in/${formatK(t.outputTokens)} out`;
        if (t.cachedTokens > 0) {r += ` (${formatK(t.cachedTokens)} cached)`;}
        if (t.reasoningTokens > 0) {r += ` +${formatK(t.reasoningTokens)} reasoning`;}
        return r;
    });
    for (const m of s.unknownTokenModels ?? []) {if (!(m in s.tokensByModel)) {te.push(`${m}: unknown tokens`);}}
    if (te.length) {p.push(`Tokens: ${te.join(" | ")}`);}
    const marker = p.length ? `Impacted by AI (${p.join(" | ")})` : "Impacted by AI";
    return `${marker}\n${buildCoAuthoredBy(s)}`;
}
export function hasActivity(s: TrackerState) {
    return s.promptCount > 0 || s.mainAgentTypes.length > 0 || s.subagentTypes.length > 0 || s.subagentCount > 0
        || Object.keys(s.tokensByModel).length > 0 || (s.unknownTokenModels?.length ?? 0) > 0;
}
export function writeFlag(g: string, s: TrackerState) {
    if (!hasActivity(s)) {return;}
    const fp = getFlagPath(g), marker = formatMarker(s);
    if (fs.existsSync(fp)) {
        const ex = fs.readFileSync(fp, "utf8").trim();
        if (ex.includes("Inline")) {
            // Merge: preserve Inline marker (VS Code extension), add agent data
            const inner = marker.split("\n")[0].match(/\((.+)\)$/)?.[1];
            const coAuthorLine = marker.split("\n").slice(1).join("\n");
            const merged = inner ? `Impacted by AI (Inline + ${inner})` : "Impacted by AI (Inline)";
            writeFileAtomic(fp, coAuthorLine ? `${merged}\n${coAuthorLine}` : merged);
            return;
        }
        // Always overwrite with latest state - state only grows, never shrinks
    }
    writeFileAtomic(fp, marker);
}

// ─── Git hook installation ──────────────────────────────────
// Stamps via prepare-commit-msg, NOT commit-msg: prepare-commit-msg is the only
// commit-time hook `git commit --no-verify` cannot skip, so AI attribution can't
// be silently bypassed. $2 is the commit source (merge/squash/message/template).
// prepare-commit-msg is a SHARED file: this plugin, the VS Code extension, and a
// repo-local team hook may all live in it. Two managed blocks keep them coexisting:
//   1. DELEGATION block, once, at the TOP - invokes the repo-local prepare-commit-msg
//      first (git ignores .git/hooks when core.hooksPath is set).
//   2. STAMP block, later - reads AI_IMPACT_PENDING and appends the marker.
// Both are replaced-in-place each run (idempotent across every session start).
// NEVER use `exit 0` to skip: in a shared file that would short-circuit every
// later block. Skip with a `case` no-op scoped to our block instead.

const PLUGIN_SENTINEL = "# AI Contribution Tracker (opencode-plugin) — stamp AI_IMPACT_PENDING";

// `git rev-parse` prints `C:/...` on Windows: that is absolute too, not relative to $(pwd).
const OLD_GIT_COMMON_CASE = 'case "$_GIT_COMMON" in /*) ;; *) _GIT_COMMON="$(pwd)/$_GIT_COMMON" ;; esac';
const GIT_COMMON_CASE = 'case "$_GIT_COMMON" in /*|[A-Za-z]:*) ;; *) _GIT_COMMON="$(pwd)/$_GIT_COMMON" ;; esac';

const PREPARE_DELEGATION_START = "# >>> AI Contribution Tracker delegation >>>";
const PREPARE_DELEGATION_END = "# <<< AI Contribution Tracker delegation <<<";
const prepareCommitMsgDelegationBlock = [
    PREPARE_DELEGATION_START,
    '_GIT_COMMON="$(git rev-parse --git-common-dir)"',
    GIT_COMMON_CASE,
    'LOCAL_HOOK="$_GIT_COMMON/hooks/prepare-commit-msg"',
    'if [ -f "$LOCAL_HOOK" ] && [ -x "$LOCAL_HOOK" ]; then',
    '    "$LOCAL_HOOK" "$@" || exit $?',
    "fi",
    PREPARE_DELEGATION_END,
].join("\n");

// True while git replays commits (rebase): a pending AI flag belongs to the next
// real commit, not to a replayed one, so both hook blocks leave it alone.
const IN_REBASE = '[ -d "$(git rev-parse --git-path rebase-merge)" ] || [ -d "$(git rev-parse --git-path rebase-apply)" ]';

const PREPARE_STAMP_START = "# >>> AI Contribution Tracker stamp >>>";
const PREPARE_STAMP_END = "# <<< AI Contribution Tracker stamp <<<";
// merge|squash = generated messages we must not touch. `commit` ($2=commit) means
// -c/-C/--amend (reuse message) - we DO stamp those, so it is NOT in the skip list.
export const prepareCommitMsgBody = [
    PREPARE_STAMP_START,
    PLUGIN_SENTINEL,
    'case "$2" in',
    "    merge|squash)",
    "        ;;",
    "    *)",
    `        if ${IN_REBASE}; then :; else`,
    '        IMPACT_FLAG=$(git rev-parse --git-path AI_IMPACT_PENDING)',
    '        STATE_FILE=$(git rev-parse --git-path ai-tracker-state.json)',
    '        if [ -f "$IMPACT_FLAG" ]; then',
    '            MARKER=$(cat "$IMPACT_FLAG")',
    '            if [ -z "$MARKER" ]; then MARKER="Impacted by AI"; fi',
    '            FIRST_LINE=$(head -n 1 "$IMPACT_FLAG")',
    '            if ! grep -qF "$FIRST_LINE" "$1"; then',
    '                echo "" >> "$1"',
    '                echo "$MARKER" >> "$1"',
    '            fi',
    '            rm "$IMPACT_FLAG"',
    '        fi',
    '        if [ -f "$STATE_FILE" ]; then rm "$STATE_FILE"; fi',
    "        fi",
    "        ;;",
    "esac",
    PREPARE_STAMP_END,
].join("\n");

const POST_COMMIT_SENTINEL = "# AI Contribution Tracker (opencode-plugin) — signal commit consumed AI state";
// Pre-2.0 plugin versions appended this unmanaged body; it is replaced by the managed block.
const LEGACY_POST_COMMIT_BODY = [
    POST_COMMIT_SENTINEL,
    'touch "$(git rev-parse --git-path AI_IMPACT_CONSUMED 2>/dev/null)" 2>/dev/null || true',
    'rm -f "$(git rev-parse --git-path AI_IMPACT_PENDING 2>/dev/null)" 2>/dev/null',
    'rm -f "$(git rev-parse --git-path ai-tracker-state.json 2>/dev/null)" 2>/dev/null',
].join("\n");
const POST_COMMIT_START = "# >>> AI Contribution Tracker consumed >>>";
const POST_COMMIT_END = "# <<< AI Contribution Tracker consumed <<<";
export const postCommitBody = [
    POST_COMMIT_START,
    POST_COMMIT_SENTINEL,
    `if ${IN_REBASE} 2>/dev/null; then :; else`,
    'touch "$(git rev-parse --git-path AI_IMPACT_CONSUMED 2>/dev/null)" 2>/dev/null || true',
    'rm -f "$(git rev-parse --git-path AI_IMPACT_PENDING 2>/dev/null)" 2>/dev/null',
    'rm -f "$(git rev-parse --git-path ai-tracker-state.json 2>/dev/null)" 2>/dev/null',
    "fi",
    POST_COMMIT_END,
].join("\n");

function escapeRegExp(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

export function upsertManagedBlock(text: string, start: string, end: string, block: string, where: "top" | "end"): string {
    const re = new RegExp(`\\n*${escapeRegExp(start)}[\\s\\S]*?${escapeRegExp(end)}\\n*`, "m");
    if (re.test(text)) {return text.replace(re, where === "end" ? `\n\n${block}\n` : `\n${block}\n`);}
    if (where === "top") {
        const m = text.match(/^#![^\n]*\n/);
        const shebang = m ? m[0] : "#!/bin/sh\n";
        const rest = m ? text.slice(m[0].length) : text;
        return `${shebang}${block}\n${rest.replace(/^\n+/, "")}`;
    }
    return `${text.replace(/\s*$/, "")}\n\n${block}\n`;
}

// True if the file already delegates to the repo-local prepare-commit-msg (ours
// OR another tool's, e.g. the VS Code extension). Prevents a SECOND delegation
// that would invoke a non-idempotent repo-local hook twice.
function hasAnyPrepareCommitMsgDelegation(text: string): boolean {
    return text.includes(PREPARE_DELEGATION_START)
        || /LOCAL_HOOK="\$_GIT_COMMON\/hooks\/prepare-commit-msg"/.test(text);
}

function readHook(hookPath: string): string | null {
    // Hook files edited on Windows may carry CRLF; sh would then see `fi\r`.
    return fs.existsSync(hookPath) ? fs.readFileSync(hookPath, "utf8").replace(/\r\n/g, "\n") : null;
}
function writeHook(hookPath: string, text: string) {
    fs.writeFileSync(hookPath, text);
    try { fs.chmodSync(hookPath, "755"); } catch { /* Windows */ }
}

export function ensurePrepareCommitMsgHook(hooksDir: string) {
    const hookPath = path.join(hooksDir, "prepare-commit-msg");
    let text = readHook(hookPath) ?? "#!/bin/sh\n";
    if (!text.startsWith("#!")) {text = "#!/bin/sh\n" + text;}
    if (text.includes(PREPARE_DELEGATION_START) || !hasAnyPrepareCommitMsgDelegation(text)) {
        text = upsertManagedBlock(text, PREPARE_DELEGATION_START, PREPARE_DELEGATION_END, prepareCommitMsgDelegationBlock, "top");
    }
    text = upsertManagedBlock(text, PREPARE_STAMP_START, PREPARE_STAMP_END, prepareCommitMsgBody, "end");
    writeHook(hookPath, text);
}

export function ensurePostCommitHook(hooksDir: string) {
    const hookPath = path.join(hooksDir, "post-commit");
    let text = readHook(hookPath) ?? "#!/bin/sh\n";
    if (!text.startsWith("#!")) {text = "#!/bin/sh\n" + text;}
    text = text.replace(`\n${LEGACY_POST_COMMIT_BODY}`, "").replace(LEGACY_POST_COMMIT_BODY, "");
    writeHook(hookPath, upsertManagedBlock(text, POST_COMMIT_START, POST_COMMIT_END, postCommitBody, "end"));
}

// Older versions installed the stamp into commit-msg (bypassable by --no-verify).
// On upgrade, drop our own commit-msg hook so we don't double-run alongside the
// prepare-commit-msg one. Only removes a file we recognize as solely ours.
const OLD_COMMIT_MSG_SENTINEL = "# AI Contribution Tracker — reads AI_IMPACT_PENDING flag";
function removeStalePluginCommitMsg(hooksDir: string) {
    const hookPath = path.join(hooksDir, "commit-msg");
    const existing = readHook(hookPath);
    if (existing === null || !existing.includes(OLD_COMMIT_MSG_SENTINEL)) {return;}
    const stripped = existing.replace(new RegExp(`\\n*${OLD_COMMIT_MSG_SENTINEL}[\\s\\S]*$`), "\n");
    if (stripped.trim() === "#!/bin/sh") {
        try { fs.unlinkSync(hookPath); } catch { /* ok */ }
    } else {
        fs.writeFileSync(hookPath, stripped);
    }
}

// A global core.hooksPath makes git ignore .git/hooks, so every hook missing from
// the global dir would silently stop running (pre-commit linters, pre-push, LFS...).
// Create a delegating stub for each missing hook. Same sentinel and body as
// cli.js, so `ai-contribution-tracker remove` cleans these up too.
const PASSTHROUGH_SENTINEL = "# ai-contribution-tracker-cli passthrough";
const PASSTHROUGH_HOOKS = ["pre-commit", "pre-push", "commit-msg", "post-commit", "post-merge", "pre-rebase", "post-checkout"];
const GIT_LFS_RESOLVER = [
    'GITLFS="${GIT_LFS_PATH:-$(command -v git-lfs 2>/dev/null)}"',
    '[ -z "$GITLFS" ] && [ -x /opt/homebrew/bin/git-lfs ] && GITLFS=/opt/homebrew/bin/git-lfs',
    '[ -z "$GITLFS" ] && [ -x /usr/local/bin/git-lfs ] && GITLFS=/usr/local/bin/git-lfs',
    '[ -z "$GITLFS" ] && [ -x /usr/bin/git-lfs ] && GITLFS=/usr/bin/git-lfs',
].join("\n");

export function ensurePassthroughHooks(hooksDir: string) {
    for (const hookName of PASSTHROUGH_HOOKS) {
        const hookPath = path.join(hooksDir, hookName);
        const existing = readHook(hookPath);
        if (existing !== null) {
            // Upgrade our own stubs to the Windows-safe absolute-path check.
            if (existing.includes(PASSTHROUGH_SENTINEL) && existing.includes(OLD_GIT_COMMON_CASE)) {
                writeHook(hookPath, existing.replace(OLD_GIT_COMMON_CASE, GIT_COMMON_CASE));
            }
            continue;
        }
        const lines = ["#!/bin/sh", PASSTHROUGH_SENTINEL];
        if (hookName.startsWith("post-")) {
            lines.push(GIT_LFS_RESOLVER, `[ -n "$GITLFS" ] && "$GITLFS" ${hookName} "$@"`, "");
        }
        lines.push(
            '_GIT_COMMON="$(git rev-parse --git-common-dir)"',
            GIT_COMMON_CASE,
            `LOCAL_HOOK="$_GIT_COMMON/hooks/${hookName}"`,
            'if [ -f "$LOCAL_HOOK" ] && [ -x "$LOCAL_HOOK" ]; then',
            '    "$LOCAL_HOOK" "$@" || exit $?',
            "fi",
            "",
        );
        writeHook(hookPath, lines.join("\n"));
    }
}

export function installHooks(hooksDir: string) {
    fs.mkdirSync(hooksDir, { recursive: true });
    removeStalePluginCommitMsg(hooksDir);
    ensurePrepareCommitMsgHook(hooksDir);
    // Before post-commit: a fresh post-commit then starts as a delegating stub
    // and our consumed-signal block is appended to it.
    ensurePassthroughHooks(hooksDir);
    ensurePostCommitHook(hooksDir);
}

function git(args: string[]): string {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}
export function ensureGitHook(log: Log) {
    let hooksDir = "";
    try { hooksDir = git(["config", "--global", "core.hooksPath"]); } catch { /* unset */ }
    if (hooksDir) { installHooks(hooksDir); return; }
    hooksDir = path.join(os.homedir(), ".config", "ai-contribution-tracker", "git-hooks");
    installHooks(hooksDir);
    try { git(["config", "--global", "core.hooksPath", gitConfigPath(hooksDir)]); }
    catch (e) { logOnce(log, `could not set core.hooksPath: ${e instanceof Error ? e.message : String(e)}`); }
}

// ─── Tracker: one normalized event set for every host ───────
interface SessionState {
    gitDir: string | null;
    isSubagent: boolean;
    parentID: string | null;
    agentName: string;
    pendingPrompts: number;      // counted before gitDir is known
    pendingModels: string[];     // collected before gitDir is known
    pendingTokens: Record<string, TokenTotals>; // usage before gitDir is known (senpi reports it before the tool runs)
    pendingUnknown: string[];
    pendingSubagents: string[];  // subagent spawns before gitDir is known
    rootAgent: string | null;    // root agent when the parent lives in another process (OmO task children)
    usage: Map<string, TokenTotals>; // per message/step high-water mark
}
export interface SessionInfo { parentID?: string | null; agent?: string; isSubagent?: boolean; rootAgent?: string }

const PATH_KEYS = ["filePath", "path", "workdir"] as const;

export function createTracker(opts: { host: string; cwd: string; log: Log }) {
    const { host, log } = opts;
    const label = (agent: string) => `${host}/${agent}`;
    const sessions = new Map<string, SessionState>();
    // Consumed is per-repo (gitDir), not per-session.
    const consumedRepos = new Set<string>();

    function isConsumed(gitDir: string | null): boolean {
        if (!gitDir) {return false;}
        if (consumedRepos.has(gitDir)) {return true;}
        if (fs.existsSync(getConsumedPath(gitDir))) {
            // Only stop THIS process from writing. The commit hooks already deleted
            // the committed state/flag; anything there now is newer, possibly another
            // host's, and must survive.
            consumedRepos.add(gitDir);
            return true;
        }
        return false;
    }
    function unconsume(gitDir: string | null) {
        if (!gitDir) {return;}
        consumedRepos.delete(gitDir);
        try { fs.unlinkSync(getConsumedPath(gitDir)); } catch { /* ok */ }
    }
    function mutate(gitDir: string, fn: (s: TrackerState) => void): TrackerState {
        // Synchronous read -> apply -> atomic write; no await in between.
        const s = loadState(gitDir, log);
        fn(s);
        saveState(gitDir, s);
        return s;
    }
    function get(sid: string, agent?: string): SessionState {
        let sess = sessions.get(sid);
        if (!sess) {
            sess = { gitDir: null, isSubagent: false, parentID: null, agentName: agent ?? "session", pendingPrompts: 0, pendingModels: [], pendingTokens: {}, pendingUnknown: [], pendingSubagents: [], rootAgent: null, usage: new Map() };
            sessions.set(sid, sess);
        }
        return sess;
    }
    function addMain(s: TrackerState, agent: string) {
        const src = label(agent);
        // A prompt recorded before the host told us the agent name used the placeholder.
        if (agent !== "session") {s.mainAgentTypes = s.mainAgentTypes.filter(a => a !== label("session"));}
        if (!s.mainAgentTypes.includes(src)) {s.mainAgentTypes.push(src);}
    }
    function addUsage(s: TrackerState, tokens: Record<string, TokenTotals>, unknown: string[], models: string[]) {
        for (const [m, d] of Object.entries(tokens)) {
            const ex = s.tokensByModel[m];
            if (ex) { ex.inputTokens += d.inputTokens; ex.outputTokens += d.outputTokens; ex.cachedTokens += d.cachedTokens; ex.reasoningTokens += d.reasoningTokens; }
            else {s.tokensByModel[m] = { ...d };}
        }
        if (unknown.length) { s.unknownTokenModels ??= []; for (const m of unknown) {if (!s.unknownTokenModels.includes(m)) {s.unknownTokenModels.push(m);}} }
        for (const m of models) {if (!s.models.includes(m)) {s.models.push(m);}}
    }
    /** Flush buffered prompts/models/usage to disk. Caller must unconsume() first if needed. */
    function flushPending(sess: SessionState, sid: string) {
        const hasUsage = Object.keys(sess.pendingTokens).length > 0 || sess.pendingUnknown.length > 0;
        if (!sess.gitDir || (sess.pendingPrompts === 0 && sess.pendingModels.length === 0 && sess.pendingSubagents.length === 0 && !hasUsage)) {return;}
        const state = mutate(sess.gitDir, s => {
            s.sessionId = sid;
            if (sess.pendingPrompts > 0) {addMain(s, sess.agentName);}
            s.promptCount += sess.pendingPrompts;
            addUsage(s, sess.pendingTokens, sess.pendingUnknown, sess.pendingModels);
            s.subagentCount += sess.pendingSubagents.length;
            for (const t of sess.pendingSubagents) {addSubagentType(s, t);}
        });
        sess.pendingSubagents = [];
        sess.pendingPrompts = 0;
        sess.pendingModels = [];
        sess.pendingTokens = {};
        sess.pendingUnknown = [];
        if (state.promptCount > 0 || state.subagentCount > 0 || Object.keys(state.tokensByModel).length > 0) {writeFlag(sess.gitDir, state);}
    }
    // A subagent can commit in a repo its root agent never touched, so that repo has
    // no state yet. Record the root agent and the subagent there, otherwise the
    // commit is stamped with a bare "Impacted by AI".
    function rootAgentOf(sess: SessionState): string | null {
        let cur: SessionState | undefined = sess;
        for (let hops = 0; cur?.parentID && hops < 10; hops++) {cur = sessions.get(cur.parentID);}
        return cur && cur !== sess && cur.agentName !== "session" ? cur.agentName : null;
    }
    function attributeSubagent(sess: SessionState) {
        if (!sess.gitDir) {return;}
        const root = rootAgentOf(sess) ?? sess.rootAgent;
        const state = mutate(sess.gitDir, s => {
            if (root && !s.mainAgentTypes.includes(label(root))) {s.mainAgentTypes.push(label(root));}
            if (sess.agentName !== "session") {addSubagentType(s, sess.agentName);}
        });
        writeFlag(sess.gitDir, state);
        if (!fs.existsSync(getFlagPath(sess.gitDir))) {writeFileAtomic(getFlagPath(sess.gitDir), `Impacted by AI\n${buildCoAuthoredBy(state)}`);}
    }

    return {
        has: (sid: string) => sessions.has(sid),
        isSubagent: (sid: string) => sessions.get(sid)?.isSubagent ?? false,

        /** Session became known (created, or classified lazily after a host restart). */
        session(sid: string, info: SessionInfo) {
            const sess = get(sid);
            sess.parentID = info.parentID ?? null;
            sess.isSubagent = info.isSubagent ?? Boolean(info.parentID);
            if (info.agent) {sess.agentName = info.agent;}
            if (info.rootAgent) {sess.rootAgent = info.rootAgent;}
        },

        /** The agent name became known after the first prompt (OpenCode 2 reports it per step). */
        agent(sid: string, agent: string) {
            const sess = get(sid);
            if (!agent || sess.agentName === agent) {return;}
            sess.agentName = agent;
            if (sess.isSubagent || !sess.gitDir || isConsumed(sess.gitDir)) {return;}
            const state = mutate(sess.gitDir, s => addMain(s, agent));
            writeFlag(sess.gitDir, state);
        },

        /** A user prompt was submitted. */
        prompt(sid: string, p: { agent?: string; model?: string }) {
            const sess = get(sid, p.agent);
            if (p.agent) {sess.agentName = p.agent;}
            if (sess.isSubagent) {return;}
            if (!sess.gitDir || isConsumed(sess.gitDir)) {
                // Unknown repo, or consumed: buffer; only a file-touching tool call un-consumes.
                sess.pendingPrompts += 1;
                if (p.model && !sess.pendingModels.includes(p.model)) {sess.pendingModels.push(p.model);}
                return;
            }
            const state = mutate(sess.gitDir, s => {
                addMain(s, sess.agentName);
                s.promptCount += 1;
                if (p.model && !s.models.includes(p.model)) {s.models.push(p.model);}
            });
            writeFlag(sess.gitDir, state);
        },

        /**
         * Final or streaming usage snapshot for one assistant message / step. `key`
         * identifies it; repeated snapshots only add the increase over the highest
         * value seen so far, so redelivery or a dip-and-recover never double counts.
         * `tokens === null`: the message finished without usage data.
         */
        usage(sid: string, key: string, model: string | undefined, tokens: RawTokens | null) {
            const sess = get(sid);
            if (sess.isSubagent) {return;}
            const modelId = model || "unknown";
            const zero: TokenTotals = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 };
            let delta: Record<string, TokenTotals> = {};
            let unknown: string[] = [];
            if (tokens === null) {
                if (sess.usage.has(key)) {return;}
                sess.usage.set(key, zero);
                unknown = [modelId];
            } else {
                const cacheRead = Number(tokens.cache?.read ?? 0) || 0;
                // OpenCode normalises tokens.input to fresh-only (cache subtracted). Total input = fresh + cache read.
                // (cache.write is not added: unchanged from plugin 1.0.x so markers stay comparable.)
                const cur: TokenTotals = { inputTokens: (Number(tokens.input ?? 0) || 0) + cacheRead, outputTokens: Number(tokens.output ?? 0) || 0,
                    cachedTokens: cacheRead, reasoningTokens: Number(tokens.reasoning ?? 0) || 0 };
                const prev = sess.usage.get(key) ?? zero;
                const hw: TokenTotals = {
                    inputTokens: Math.max(prev.inputTokens, cur.inputTokens), outputTokens: Math.max(prev.outputTokens, cur.outputTokens),
                    cachedTokens: Math.max(prev.cachedTokens, cur.cachedTokens), reasoningTokens: Math.max(prev.reasoningTokens, cur.reasoningTokens),
                };
                sess.usage.set(key, hw);
                const d: TokenTotals = {
                    inputTokens: hw.inputTokens - prev.inputTokens, outputTokens: hw.outputTokens - prev.outputTokens,
                    cachedTokens: hw.cachedTokens - prev.cachedTokens, reasoningTokens: hw.reasoningTokens - prev.reasoningTokens,
                };
                if (d.inputTokens <= 0 && d.outputTokens <= 0 && d.cachedTokens <= 0 && d.reasoningTokens <= 0) {return;}
                delta = { [modelId]: d };
            }
            const models = model ? [model] : [];
            // After a commit, the rest of that turn's usage belongs to the committed work: dropped, as in 1.0.x.
            if (sess.gitDir && isConsumed(sess.gitDir)) {return;}
            if (!sess.gitDir) {
                // Buffered until a tool call shows which repo the work is in.
                const merged = { ...zero, ...sess.pendingTokens[modelId] };
                for (const d of Object.values(delta)) {
                    merged.inputTokens += d.inputTokens; merged.outputTokens += d.outputTokens; merged.cachedTokens += d.cachedTokens; merged.reasoningTokens += d.reasoningTokens;
                    sess.pendingTokens[modelId] = merged;
                }
                for (const m of unknown) {if (!sess.pendingUnknown.includes(m)) {sess.pendingUnknown.push(m);}}
                for (const m of models) {if (!sess.pendingModels.includes(m)) {sess.pendingModels.push(m);}}
                return;
            }
            const state = mutate(sess.gitDir, s => addUsage(s, delta, unknown, models));
            writeFlag(sess.gitDir, state);
        },

        /**
         * A tool finished. `args` are the tool's raw arguments (path keys: filePath, path,
         * workdir; relative paths resolve against `cwd`). `subagentType` is set when the
         * tool spawned a subagent.
         */
        tool(sid: string, args: Record<string, unknown> | undefined, subagentType: string | undefined, cwd = opts.cwd) {
            const sess = get(sid);
            const a = args ?? {};
            const key = PATH_KEYS.find(k => typeof a[k] === "string" && a[k]);
            // Resolve gitDir for ALL sessions (main + subagents) so the flag exists when any agent commits
            if ((!sess.gitDir || !fs.existsSync(sess.gitDir)) && key) {
                sess.gitDir = findGitDir(repoSearchDir(a[key] as string, key === "workdir", cwd));
                if (sess.gitDir) {
                    if (!sess.isSubagent) { unconsume(sess.gitDir); flushPending(sess, sid); }
                    else {attributeSubagent(sess);}
                }
            }
            if (!sess.gitDir) {
                // A spawn before any file touch (OmO's root often only delegates) is kept like a prompt.
                if (subagentType !== undefined && !sess.isSubagent) {sess.pendingSubagents.push(subagentType);}
                return;
            }
            if (isConsumed(sess.gitDir) && key) {
                unconsume(sess.gitDir);
                if (sess.isSubagent) {attributeSubagent(sess);} else {flushPending(sess, sid);}
            }
            if (isConsumed(sess.gitDir) || sess.isSubagent || subagentType === undefined) {return;}
            const state = mutate(sess.gitDir, s => {
                s.subagentCount += 1;
                addSubagentType(s, subagentType);
            });
            writeFlag(sess.gitDir, state); // keep flag current for commit-before-idle
        },

        /** The agent finished its turn: make sure the flag reflects everything recorded. */
        idle(sid: string) {
            const sess = sessions.get(sid);
            if (!sess || sess.isSubagent || !sess.gitDir || isConsumed(sess.gitDir)) {return;}
            writeFlag(sess.gitDir, loadState(sess.gitDir, log));
        },

        end(sid: string) { sessions.delete(sid); },
    };
}
export type Tracker = ReturnType<typeof createTracker>;

/**
 * "task" means "a subagent of unknown type" (no type in the tool args, or an OmO child that cannot
 * see its category). A concrete type from the same commit replaces it instead of listing both.
 */
export function addSubagentType(s: TrackerState, type: string) {
    if (type === "task" && s.subagentTypes.some(t => t !== "task")) {return;}
    if (type !== "task") {s.subagentTypes = s.subagentTypes.filter(t => t !== "task");}
    if (!s.subagentTypes.includes(type)) {s.subagentTypes.push(type);}
}
/** Subagent type from a subagent tool's arguments; never "[object Object]". */
export function subagentTypeOf(args: Record<string, unknown> | undefined, ...keys: string[]): string {
    for (const k of keys) { const v = args?.[k]; if (typeof v === "string" && v) {return v;} }
    return "task";
}
