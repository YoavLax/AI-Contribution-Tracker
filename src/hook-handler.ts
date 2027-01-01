#!/usr/bin/env node
/**
 * AI Commit Tracker - Copilot Hook Handler
 * 
 * Standalone Node.js script invoked by VS Code Copilot Hooks.
 * Receives JSON on stdin, dispatches by hookEventName.
 * Tracks agent sessions, prompt counts, and model info per-repo,
 * accumulating state until a commit consumes it.
 *
 * The git hooks call it with arguments instead: <hook> <git dir> <message file> [source]
 * 
 * Hook events handled:
 * - SessionStart: Initialize/load per-repo tracking state
 * - UserPromptSubmit: Increment prompt count
 * - SubagentStart: Record agent type/name
 * - Stop: Parse transcript for model, write AI_IMPACT_PENDING flag
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';
import {
    AgentActivity,
    CLAUDE_SESSION_ID_RE,
    claudeConfigDir,
    claudeUsageToTotals,
    consumeClaudeSession,
    copilotHomeDir,
    emptyActivity,
    getClaudeEnvSessionId,
    hasActivity,
    isClaudeTranscriptPath,
    mergeActivity,
    mergeTokens,
    recordNestedCopilotSession,
} from './claude-session';
import { collectHermesActivity, HERMES_EVENTS, hermesHome, hermesRootSession, rememberHermesHome } from './hermes-session';
import { sanitizeSingleLine, unionStrings, writeFileAtomic } from './hook-utils';
import { withFileLock } from './file-lock';
import { cleanReposBelow, CommitAgent, envAgent, findCommitAgent, hasEditsSince, hasLeftoversSince, hasRunningSubagents, latestTurnStart, loadAgentSession, recordAgentEvent, sessionGitDirs } from './agent-sessions';
import { findMarker, parseFlag } from './commit-message';
import { GIT_HOOK_EVENTS, GitHookEvent, isGenerated, isReplay, runGitHook, Stamp } from './commit-stamp';
import { canonicalPath, commonDirOf, isInside } from './git-dir';
import { openReadOnlyDb } from './sqlite';

// ─── Portable Path Resolution ────────────────────────────────────────────────
// The core logic runs in two contexts:
//   1. Inside the VS Code extension — hook-handler.js lives in the extension's
//      globalStorage, so cross-repo data files sit at __dirname/.. and the
//      Copilot OTEL DB at __dirname/../../github.copilot-chat/agent-traces.db.
//   2. As the standalone `ai-track` binary — it sets AI_TRACKER_DATA_DIR (and
//      optionally AI_TRACKER_OTEL_DB) so this same logic finds the same files
//      regardless of where the binary lives.

/** Directory holding cross-repo state: active-workspace.json, pending/, session-repo-map.json */
export function getDataDir(): string {
    const override = process.env.AI_TRACKER_DATA_DIR;
    if (override && override.trim()) {
        try { fs.mkdirSync(override, { recursive: true }); } catch { /* best effort */ }
        return override;
    }
    return path.join(__dirname, '..');
}

/** Candidate VS Code globalStorage roots across stable + Insiders on all platforms. */
function getVSCodeGlobalStorageDirs(): string[] {
    const home = os.homedir();
    const dirs: string[] = [];
    if (process.platform === 'win32') {
        const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
        dirs.push(
            path.join(appData, 'Code', 'User', 'globalStorage'),
            path.join(appData, 'Code - Insiders', 'User', 'globalStorage'),
        );
    } else if (process.platform === 'darwin') {
        const base = path.join(home, 'Library', 'Application Support');
        dirs.push(
            path.join(base, 'Code', 'User', 'globalStorage'),
            path.join(base, 'Code - Insiders', 'User', 'globalStorage'),
        );
    } else {
        const base = path.join(home, '.config');
        dirs.push(
            path.join(base, 'Code', 'User', 'globalStorage'),
            path.join(base, 'Code - Insiders', 'User', 'globalStorage'),
        );
    }
    return dirs;
}

/**
 * Resolve the Copilot OTEL SQLite DB (agent-traces.db).
 * Order: explicit env override → extension-relative legacy path → discovery of
 * the most-recently-modified agent-traces.db under VS Code globalStorage.
 * The final discovery step is what lets the standalone binary read the same
 * token data the extension writes, even though it lives outside globalStorage.
 */
export function resolveOtelDbPath(): string | null {
    const override = process.env.AI_TRACKER_OTEL_DB;
    if (override && fs.existsSync(override)) { return override; }

    const legacy = path.join(__dirname, '..', '..', 'github.copilot-chat', 'agent-traces.db');
    if (fs.existsSync(legacy)) { return legacy; }

    let best: { p: string; mtime: number } | null = null;
    for (const gs of getVSCodeGlobalStorageDirs()) {
        const candidate = path.join(gs, 'github.copilot-chat', 'agent-traces.db');
        try {
            if (fs.existsSync(candidate)) {
                const mtime = fs.statSync(candidate).mtimeMs;
                if (!best || mtime > best.mtime) { best = { p: candidate, mtime }; }
            }
        } catch { /* ignore unreadable */ }
    }
    return best ? best.p : null;
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface HookInput {
    timestamp: string;
    cwd: string;
    // VS Code sends snake_case; we accept both
    sessionId?: string;
    session_id?: string;
    hookEventName?: string;
    hook_event_name?: string;
    transcript_path?: string;
    // SessionStart
    source?: string;
    // UserPromptSubmit
    prompt?: string;
    // SubagentStart / SubagentStop
    agent_id?: string;
    agent_type?: string;
    // Stop
    stop_hook_active?: boolean;
    // PreToolUse / PostToolUse
    tool_name?: string;
    tool_input?: Record<string, unknown>;
    // CommitMsg (injected by commit-msg shell hook, not VS Code)
    gitDir?: string;
    /** Commit message file ($1 of prepare-commit-msg), when the hook could pass it safely. */
    msgFile?: string;
    /** prepare-commit-msg $2: message | template | merge | squash | commit | '' */
    commitSource?: string;
}

export interface TrackerState {
    promptCount: number;
    subagentCount: number;
    mainAgentTypes: string[];
    subagentTypes: string[];
    activeSubagents: number;
    models: string[];
    subagentModels: string[];
    sessionId: string | null;
    /** All session IDs that contributed since the last commit (for transcript reading) */
    sessionIds: string[];
    /** Claude transcript paths keyed by session ID (persisted at SessionStart/Stop for CommitMsg-time reading) */
    sessionTranscripts: Record<string, string>;
    stateCreatedAt: string;
    lastUpdated: string;
    // Token usage from OTEL SQLite DB (populated at Stop event), keyed by response model
    tokensByModel: Record<string, TokenTotals>;
    /**
     * Claude Code sessions that touched this repo since the last commit. Only the
     * association is kept (hook counters are not used for Claude): at commit time
     * the session transcripts are read, scoped by the session watermark.
     */
    claudeSessionIds?: string[];
    /** The same for Hermes sessions, which are read from Hermes's own database. */
    hermesSessionIds?: string[];
    /**
     * Start (epoch ms) of the first turn whose work is not committed yet. Null: the turns so
     * far changed no files, so they do not mark a commit, but still count towards the next
     * one an agent contributes to. Missing: unknown, treated as pending.
     */
    pendingSince?: number | null;
    /** The pending work is known to have changed files: later turns cannot discard it. */
    hasEdits?: boolean;
    /** State recorded outside any repo: git dirs that work is known not to have changed. */
    cleanRepos?: string[];
    /** Set by a commit that left out files changed since this time (epoch ms). */
    leftoverSince?: number;
}

// ─── Git Discovery ───────────────────────────────────────────────────────────

/**
 * Find the .git directory for the given working directory.
 */
export function findGitDir(cwd: string): string | null {
    // Check for .git directory directly
    const dotGit = path.join(cwd, '.git');
    if (fs.existsSync(dotGit)) {
        // Could be a file (worktree) or directory
        if (fs.statSync(dotGit).isDirectory()) {
            return dotGit;
        }
        // Worktree: .git is a file pointing to the real git dir
        const content = fs.readFileSync(dotGit, 'utf8').trim();
        const match = content.match(/^gitdir:\s*(.+)$/);
        if (match) {
            const resolved = path.resolve(cwd, match[1]);
            if (fs.existsSync(resolved)) {
                return resolved;
            }
        }
    }

    // Fallback: use git rev-parse
    try {
        const gitDir = execSync('git rev-parse --git-dir', {
            cwd,
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
        }).trim();
        const resolved = path.resolve(cwd, gitDir);
        if (fs.existsSync(resolved)) {
            return resolved;
        }
    } catch {
        // Not a git repository
    }

    return null;
}

/**
 * Fallback git dir resolution for when hook events arrive with a non-repo cwd
 * (e.g. Copilot CLI running from C:\WINDOWS\system32).
 *
 * Reads the active-workspace.json file written by the VS Code extension, which
 * lists all currently open workspace root paths. If exactly one is a git repo
 * we use it. If there are multiple we pick the one with the most recent
 * ai-tracker-state.json — i.e. the repo with live AI activity.
 */
export function findGitDirFromActiveWorkspace(): string | null {
    try {
        // Written by the VS Code extension into its globalStorage (or the binary's data dir).
        const activeWorkspacePath = path.join(getDataDir(), 'active-workspace.json');
        if (!fs.existsSync(activeWorkspacePath)) { return null; }

        const data = JSON.parse(fs.readFileSync(activeWorkspacePath, 'utf8')) as { workspaces?: string[] };
        const workspaces: string[] = data.workspaces || [];
        if (workspaces.length === 0) { return null; }

        const candidates: Array<{ gitDir: string; mtime: number }> = [];
        for (const ws of workspaces) {
            const gitDir = findGitDir(ws);
            if (!gitDir) { continue; }
            const stateFile = path.join(gitDir, 'ai-tracker-state.json');
            const mtime = fs.existsSync(stateFile)
                ? fs.statSync(stateFile).mtimeMs
                : 0;
            candidates.push({ gitDir, mtime });
        }

        if (candidates.length === 0) { return null; }
        // Prefer the repo with the most recently touched state file
        candidates.sort((a, b) => b.mtime - a.mtime);
        return candidates[0].gitDir;
    } catch {
        return null;
    }
}

/**
 * A repo without pending state may be committing work recorded elsewhere: the session
 * runs in another worktree of the same repo, or in another repo. `agent` is the one this
 * commit was attributed to.
 * That state is moved here, unless its own repo still has uncommitted edits of that work.
 */
function migrateStateFromOtherRepos(targetGitDir: string, agent: CommitAgent | null): TrackerState | null {
    // Not agent work, so an agent busy in another worktree must keep its state.
    if (!agent) { return null; }
    try {
        let workspaces: string[] = [];
        try {
            workspaces = (JSON.parse(fs.readFileSync(path.join(getDataDir(), 'active-workspace.json'), 'utf8')) as { workspaces?: string[] }).workspaces ?? [];
        } catch { /* not written yet */ }
        const gitDirs = [...workspaces.map((ws) => fs.existsSync(ws) ? findGitDir(ws) : null), ...sessionGitDirs(getDataDir())]
            .filter((dir): dir is string => dir !== null && fs.existsSync(dir));

        const target = canonicalPath(targetGitDir);
        const targetCommonDir = canonicalPath(commonDirOf(targetGitDir));
        const candidates = [...new Set(gitDirs.map(canonicalPath))]
            .filter((dir) => dir !== target && fs.existsSync(getStatePath(dir)))
            .map((gitDir) => ({ gitDir, state: loadState(gitDir) }))
            .filter(({ gitDir, state }) => hasStateActivity(state) &&
                (canonicalPath(commonDirOf(gitDir)) === targetCommonDir || (!!agent.sessionId && state.sessionIds.includes(agent.sessionId))))
            .sort((a, b) => Date.parse(b.state.lastUpdated) - Date.parse(a.state.lastUpdated));
        for (const { gitDir, state } of candidates) {
            if (hasEditsSince(gitDir, Date.parse(state.stateCreatedAt))) { continue; }
            Object.assign(state, { pendingSince: undefined, hasEdits: undefined });
            saveState(targetGitDir, state);
            writeFlagEagerly(targetGitDir, state);
            try { fs.unlinkSync(getStatePath(gitDir)); } catch { /* ok */ }
            try { fs.unlinkSync(getFlagPath(gitDir)); } catch { /* ok */ }
            return state;
        }
    } catch { /* best effort */ }
    return null;
}

// ─── Pending State (CLI events with no gitDir) ──────────────────────────────

/**
 * Returns a directory in globalStorage used to accumulate state from hook events
 * that arrive without a valid git repo context (e.g. Copilot CLI with cwd=homedir).
 * At CommitMsg time, this pending state is consumed and moved to the correct repo.
 */
export function getPendingStateDir(): string {
    const dir = path.join(getDataDir(), 'pending');
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
}

// ─── Session-to-Repo Mapping ─────────────────────────────────────────────────

const SESSION_MAP_FILENAME = 'session-repo-map.json';

function getSessionMapPath(): string {
    return path.join(getDataDir(), SESSION_MAP_FILENAME);
}

function saveSessionRepo(sessionId: string, gitDir: string): void {
    try {
        const mapPath = getSessionMapPath();
        let map: Record<string, string> = {};
        if (fs.existsSync(mapPath)) {
            map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
        }
        map[sessionId] = gitDir;
        fs.writeFileSync(mapPath, JSON.stringify(map));
    } catch { /* best effort */ }
}

function lookupSessionRepo(sessionId: string): string | null {
    try {
        const mapPath = getSessionMapPath();
        if (!fs.existsSync(mapPath)) { return null; }
        const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
        return map[sessionId] || null;
    } catch { return null; }
}

function clearSessionRepo(sessionId: string): void {
    try {
        const mapPath = getSessionMapPath();
        if (!fs.existsSync(mapPath)) { return; }
        const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
        delete map[sessionId];
        fs.writeFileSync(mapPath, JSON.stringify(map));
    } catch { /* best effort */ }
}

// ─── State Management ────────────────────────────────────────────────────────

const STATE_FILENAME = 'ai-tracker-state.json';
const FLAG_FILENAME = 'AI_IMPACT_PENDING';

export function getStatePath(gitDir: string): string {
    return path.join(gitDir, STATE_FILENAME);
}

export function getFlagPath(gitDir: string): string {
    return path.join(gitDir, FLAG_FILENAME);
}

/** Strip zero-width and other invisible Unicode characters from text destined for flag files / commit messages. */
function stripInvisibleChars(text: string): string {
    return text.replace(/[^\x20-\x7E\n]/g, '');
}

/**
 * Convert an ISO timestamp (UTC) to the local-time format used in VS Code log files.
 * Log format: "2026-04-19 13:12:00.000"
 */
function isoToLogTimestamp(iso: string): string {
    const d = new Date(iso);
    const pad = (n: number, len = 2) => String(n).padStart(len, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

export function loadState(gitDir: string): TrackerState {
    const statePath = getStatePath(gitDir);
    if (fs.existsSync(statePath)) {
        try {
            const raw = fs.readFileSync(statePath, 'utf8');
            const parsed = JSON.parse(raw) as TrackerState;
            // Ensure new fields are arrays (backward compat)
            if (!Array.isArray(parsed.mainAgentTypes)) {
                parsed.mainAgentTypes = [];
            }
            if (!Array.isArray(parsed.subagentTypes)) {
                // Migrate from old agentTypes field
                parsed.subagentTypes = Array.isArray((parsed as any).agentTypes) ? (parsed as any).agentTypes : [];
            }
            // Ensure new fields have defaults for backward compat
            if (typeof parsed.subagentCount !== 'number') {
                parsed.subagentCount = 0;
            }
            if (typeof parsed.activeSubagents !== 'number') {
                parsed.activeSubagents = 0;
            }
            if (!Array.isArray(parsed.models)) {
                // Migrate from old single model field
                parsed.models = (parsed as any).model ? [(parsed as any).model] : [];
            }
            if (typeof parsed.sessionId !== 'string') {
                parsed.sessionId = null;
            }
            if (!Array.isArray(parsed.sessionIds)) {
                parsed.sessionIds = parsed.sessionId ? [parsed.sessionId] : [];
            }
            if (typeof parsed.sessionTranscripts !== 'object' || parsed.sessionTranscripts === null) {
                parsed.sessionTranscripts = {};
            }
            if (!Array.isArray(parsed.subagentModels)) {
                parsed.subagentModels = [];
            }
            if (!Array.isArray(parsed.claudeSessionIds)) {
                parsed.claudeSessionIds = [];
            }
            if (!Array.isArray(parsed.hermesSessionIds)) {
                parsed.hermesSessionIds = [];
            }
            if (typeof parsed.stateCreatedAt !== 'string') {
                parsed.stateCreatedAt = parsed.lastUpdated || new Date().toISOString();
            }
            // Backward compat: older state files may have flat token fields or no token data
            if (typeof parsed.tokensByModel !== 'object' || parsed.tokensByModel === null) {
                const byModel: Record<string, TokenTotals> = {};
                const legacy = parsed as unknown as Record<string, number>;
                if ((legacy['inputTokens'] ?? 0) > 0) {
                    byModel['unknown'] = {
                        inputTokens: legacy['inputTokens'] ?? 0,
                        outputTokens: legacy['outputTokens'] ?? 0,
                        cachedTokens: legacy['cachedTokens'] ?? 0,
                        reasoningTokens: legacy['reasoningTokens'] ?? 0,
                    };
                }
                parsed.tokensByModel = byModel;
            }
            return parsed;
        } catch {
            // Corrupted state file, start fresh
        }
    }
    return {
        promptCount: 0,
        subagentCount: 0,
        mainAgentTypes: [],
        subagentTypes: [],
        activeSubagents: 0,
        models: [],
        subagentModels: [],
        sessionId: null,
        sessionIds: [],
        sessionTranscripts: {},
        stateCreatedAt: new Date().toISOString(),
        lastUpdated: new Date().toISOString(),
        tokensByModel: {},
        claudeSessionIds: [],
        hermesSessionIds: [],
    };
}

export function saveState(gitDir: string, state: TrackerState): void {
    state.lastUpdated = new Date().toISOString();
    // Atomic (tmp + rename): concurrent hook processes never read a partial file.
    writeFileAtomic(getStatePath(gitDir), JSON.stringify(state, null, 2));
}

// ─── Transcript Parsing ─────────────────────────────────────────────────────

export interface TranscriptMetadata {
    model: string | null;
    producer: string | null;
}

/**
 * Best-effort extraction of metadata from transcript file.
 * Transcript is JSONL (one JSON object per line).
 * Extracts:
 * - model: not currently present in transcripts, but we scan just in case
 * - producer: e.g. "copilot-agent" from session.start entry
 */
export function extractTranscriptMetadata(transcriptPath: string): TranscriptMetadata {
    const result: TranscriptMetadata = { model: null, producer: null };

    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
        return result;
    }

    try {
        const content = fs.readFileSync(transcriptPath, 'utf8');
        const lines = content.split('\n').filter(l => l.trim());

        for (const line of lines) {
            try {
                const entry = JSON.parse(line);

                // Extract producer from session.start
                const producer = entry.type === 'session.start' ? sanitizeSingleLine(entry.data?.producer) : '';
                if (producer) {
                    result.producer = producer;
                }

                // Look for model field (future-proofing)
                if (entry.data) {
                    const model = sanitizeSingleLine(findModelInObject(entry.data, 0));
                    if (model) {
                        result.model = model;
                    }
                }
            } catch {
                // Skip unparseable lines
            }

            // Stop early if we found everything
            if (result.model && result.producer) {
                break;
            }
        }
    } catch {
        // Can't read transcript, skip
    }

    return result;
}

function findModelInObject(obj: unknown, depth: number = 0): string | null {
    if (depth > 5 || typeof obj !== 'object' || obj === null) {
        return null;
    }

    const record = obj as Record<string, unknown>;

    // Check direct model fields
    for (const key of ['model', 'modelId', 'model_id']) {
        if (typeof record[key] === 'string' && record[key]) {
            return record[key] as string;
        }
    }

    // Recurse into nested objects and arrays
    for (const value of Object.values(record)) {
        if (Array.isArray(value)) {
            for (const item of value) {
                const result = findModelInObject(item, depth + 1);
                if (result) {
                    return result;
                }
            }
        } else if (typeof value === 'object' && value !== null) {
            const result = findModelInObject(value, depth + 1);
            if (result) {
                return result;
            }
        }
    }

    return null;
}

// ─── Copilot CLI Transcript Parsing ──────────────────────────────────────────

/**
 * Extract model and token data from a Copilot CLI session transcript.
 * The transcript is at ~/.copilot/session-state/<session_id>/events.jsonl
 * and is written incrementally during the session.
 *
 * At CommitMsg time (before Stop fires), we can get:
 * - Model name from session.model_change event (written at session start)
 * - Model name from assistant.message entries
 *
 * At Stop time, session.shutdown has full token breakdown per model. A resumed session
 * still has the totals of its earlier runs: those up to `afterMs` were already attributed.
 */
export function extractFromCliTranscript(sessionId: string, transcriptPath?: string, afterMs?: number): {
    models: string[];
    tokensByModel: Record<string, TokenTotals>;
} {
    const result: { models: string[]; tokensByModel: Record<string, TokenTotals> } = {
        models: [],
        tokensByModel: {},
    };

    // Derive transcript path from session ID if not provided
    const tp = transcriptPath || path.join(copilotHomeDir(), 'session-state', sessionId, 'events.jsonl');
    if (!fs.existsSync(tp)) { return result; }

    try {
        const content = fs.readFileSync(tp, 'utf8');
        for (const line of content.split('\n')) {
            if (!line.trim()) { continue; }
            try {
                const entry = JSON.parse(line);
                // Model from session.model_change
                if (entry.type === 'session.model_change') {
                    const model = sanitizeSingleLine(entry.data?.newModel);
                    if (model && !result.models.includes(model)) { result.models.push(model); }
                }
                // Model from assistant.message
                if (entry.type === 'assistant.message') {
                    const model = sanitizeSingleLine(entry.data?.model);
                    if (model && !result.models.includes(model)) { result.models.push(model); }
                }
                // Full metrics from session.shutdown (only available after Stop)
                const alreadyAttributed = afterMs !== undefined && Date.parse(entry.timestamp) <= afterMs;
                if (entry.type === 'session.shutdown' && entry.data?.modelMetrics && !alreadyAttributed) {
                    const metrics = entry.data.modelMetrics as Record<string, {
                        usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; reasoningTokens?: number };
                    }>;
                    for (const [rawModel, data] of Object.entries(metrics)) {
                        const model = sanitizeSingleLine(rawModel);
                        if (model && data?.usage) {
                            result.tokensByModel[model] = {
                                inputTokens: data.usage.inputTokens || 0,
                                outputTokens: data.usage.outputTokens || 0,
                                cachedTokens: data.usage.cacheReadTokens || 0,
                                reasoningTokens: data.usage.reasoningTokens || 0,
                            };
                            if (!result.models.includes(model)) { result.models.push(model); }
                        }
                    }
                }
            } catch { /* skip unparseable lines */ }
        }
    } catch { /* best effort */ }

    return result;
}

// ─── Claude Code Transcript Parsing ────────────────────────────────────────

/**
 * Derive the expected Claude Code transcript path for a session ID and cwd.
 * Claude Code stores transcripts at:
 *   ~/.claude/projects/<cwd-dashified>/<sessionId>.jsonl
 * where cwd-dashified replaces [:\/] with '-'.
 */
export function deriveClaudeTranscriptPath(sessionId: string, cwd?: string): string {
    const projectsDir = path.join(claudeConfigDir(), 'projects');
    if (cwd) {
        const dashified = cwd.replace(/[:\\/]/g, '-');
        return path.join(projectsDir, dashified, `${sessionId}.jsonl`);
    }
    // Without cwd, search all project dirs for a matching session file
    if (fs.existsSync(projectsDir)) {
        for (const project of fs.readdirSync(projectsDir)) {
            const candidate = path.join(projectsDir, project, `${sessionId}.jsonl`);
            if (fs.existsSync(candidate)) {
                return candidate;
            }
        }
    }
    return '';
}

/**
 * Extract model names and per-turn token usage from a Claude Code transcript.
 *
 * Claude Code transcript = ~/.claude/projects/<cwd-dashified>/<sessionId>.jsonl
 * Schema (per-turn, unlike Copilot CLI which only has totals at shutdown):
 *   type:"assistant" entries carry message.model and message.usage with:
 *     input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens
 *
 * Token mapping:
 *   input_tokens + cache_creation_input_tokens + cache_read_input_tokens → inputTokens  (total input = fresh + creation + cached)
 *   output_tokens                                                        → outputTokens
 *   cache_read_input_tokens                                              → cachedTokens  (subset of inputTokens)
 *   (no reasoning field in Claude Code today)                            → reasoningTokens = 0
 *
 * Returns same shape as extractFromCliTranscript for drop-in use.
 *
 * IMPORTANT — per-commit scoping:
 * Unlike Copilot CLI (one transcript file per session lifecycle, terminated by a single
 * session.shutdown), a Claude Code session can be `--resume`d across many separate
 * invocations spanning multiple commits or even days, all appended to the SAME
 * <sessionId>.jsonl file. If we summed the whole file unconditionally on every call,
 * every commit within a resumed session would re-report the FULL cumulative session
 * total (including turns already attributed to earlier commits) instead of just the
 * turns since the last commit. `afterMs` (typically `state.stateCreatedAt`, reset by
 * `resetStateAfterCommit`) scopes extraction the same way `queryTokensFromOtel` scopes
 * its SQL query, so only turns that happened after the last commit are counted.
 */
export function extractFromClaudeTranscript(sessionId: string, transcriptPath?: string, afterMs?: number): {
    models: string[];
    tokensByModel: Record<string, TokenTotals>;
} {
    const result: { models: string[]; tokensByModel: Record<string, TokenTotals> } = {
        models: [],
        tokensByModel: {},
    };

    // Prefer explicit path, then derive by searching ~/.claude/projects/
    const tp = transcriptPath || deriveClaudeTranscriptPath(sessionId);
    if (!tp || !fs.existsSync(tp)) { return result; }

    // Claude writes one line per content block of an API message, each repeating
    // the same message.id + usage: count each message once.
    const seenMessageIds = new Set<string>();
    try {
        const content = fs.readFileSync(tp, 'utf8');
        for (const line of content.split('\n')) {
            if (!line.trim()) { continue; }
            try {
                const entry = JSON.parse(line);
                // Only process assistant turns
                if (entry.type !== 'assistant') { continue; }

                // Skip turns already accounted for by a previous commit. Claude Code
                // transcript lines carry a top-level ISO `timestamp` field.
                if (afterMs !== undefined && typeof entry.timestamp === 'string') {
                    const entryMs = new Date(entry.timestamp).getTime();
                    if (!isNaN(entryMs) && entryMs <= afterMs) { continue; }
                }

                const msg = entry.message;
                if (!msg) { continue; }

                // Extract model — skip synthetic/error entries
                const model = sanitizeSingleLine(msg.model);
                if (!model || model === '<synthetic>') { continue; }

                if (!result.models.includes(model)) { result.models.push(model); }

                if (typeof msg.id === 'string' && msg.id) {
                    if (seenMessageIds.has(msg.id)) { continue; }
                    seenMessageIds.add(msg.id);
                }

                // Accumulate token usage per model
                if (msg.usage && typeof msg.usage === 'object') {
                    const totals = claudeUsageToTotals(msg.usage as Record<string, unknown>);
                    if (totals.inputTokens > 0 || totals.outputTokens > 0) {
                        result.tokensByModel = mergeTokens(result.tokensByModel, { [model]: totals });
                    }
                }
            } catch { /* skip unparseable lines */ }
        }
    } catch { /* best effort */ }

    return result;
}

// ─── Copilot Chat Log Parsing ────────────────────────────────────────────────

/**
 * Scans the VS Code Copilot Chat output log file for models used in the session.
 * Uses the session_id to find the correct VS Code window, then reads only that
 * window's log file for model entries.
 * 
 * @param logsBaseDir Optional override for the logs base directory (used in tests)
 * @param sessionId The Copilot session ID to scope to the correct window
 */
export function extractModelFromCopilotLog(logsBaseDir?: string, sessionId?: string | null, afterTimestamp?: string): LogModels {
    const allModels: string[] = [];
    const allSubagentModels: string[] = [];
    try {
        const baseDirs = logsBaseDir
            ? [logsBaseDir]
            : getVSCodeLogDirs();

        for (const logsDir of baseDirs) {
            if (!fs.existsSync(logsDir)) { continue; }

            // Find the most recent session folder (YYYYMMDDTHHMMSS format)
            const folders = fs.readdirSync(logsDir)
                .filter(f => /^\d{8}T\d{6}$/.test(f))
                .sort()
                .reverse();
            if (folders.length === 0) { continue; }

            const latestFolder = path.join(logsDir, folders[0]);
            const result = searchLogFolderForModel(latestFolder, sessionId, afterTimestamp);
            for (const m of result.models) {
                if (!allModels.includes(m)) { allModels.push(m); }
            }
            for (const m of result.subagentModels) {
                if (!allSubagentModels.includes(m)) { allSubagentModels.push(m); }
            }
        }
    } catch {
        // Best-effort: any failure is silently ignored
    }
    return { models: allModels, subagentModels: allSubagentModels };
}

function getVSCodeLogDirs(): string[] {
    const home = os.homedir();
    if (process.platform === 'win32') {
        const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
        return [
            path.join(appData, 'Code - Insiders', 'logs'),
            path.join(appData, 'Code', 'logs'),
        ];
    } else if (process.platform === 'darwin') {
        return [
            path.join(home, 'Library', 'Application Support', 'Code - Insiders', 'logs'),
            path.join(home, 'Library', 'Application Support', 'Code', 'logs'),
        ];
    } else {
        return [
            path.join(home, '.config', 'Code - Insiders', 'logs'),
            path.join(home, '.config', 'Code', 'logs'),
        ];
    }
}

function searchLogFolderForModel(dir: string, sessionId?: string | null, afterTimestamp?: string): LogModels {
    const models: string[] = [];
    const subagentModels: string[] = [];

    function mergeResult(result: LogModels): void {
        for (const m of result.models) { if (!models.includes(m)) { models.push(m); } }
        for (const m of result.subagentModels) { if (!subagentModels.includes(m)) { subagentModels.push(m); } }
    }

    // If we have a session_id, find the specific window that ran this session
    // by checking which "GitHub Copilot Chat Hooks.log" contains the session_id
    if (sessionId) {
        try {
            const windowDirs = fs.readdirSync(dir, { withFileTypes: true })
                .filter(e => e.isDirectory() && e.name.startsWith('window'));

            for (const windowDir of windowDirs) {
                const hooksLog = path.join(dir, windowDir.name, 'exthost', 'GitHub.copilot-chat', 'GitHub Copilot Chat Hooks.log');
                try {
                    if (fs.existsSync(hooksLog)) {
                        const content = fs.readFileSync(hooksLog, 'utf8');
                        if (content.includes(sessionId)) {
                            // Found our window — read its Chat log for models
                            const chatLog = path.join(dir, windowDir.name, 'exthost', 'GitHub.copilot-chat', 'GitHub Copilot Chat.log');
                            mergeResult(parseModelFromLogFile(chatLog, afterTimestamp));
                            return { models, subagentModels };
                        }
                    }
                } catch { /* skip unreadable */ }
            }
        } catch { /* fall through to recursive scan */ }
    }

    // Fallback: scan all windows (no session_id or window not found)
    function recurse(d: string): void {
        try {
            for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
                const full = path.join(d, entry.name);
                if (entry.isDirectory()) {
                    recurse(full);
                } else if (entry.name === 'GitHub Copilot Chat.log') {
                    mergeResult(parseModelFromLogFile(full, afterTimestamp));
                }
            }
        } catch { /* ignore unreadable dirs */ }
    }

    recurse(dir);
    return { models, subagentModels };
}

export interface LogModels {
    models: string[];
    subagentModels: string[];
}

export function parseModelFromLogFile(filePath: string, afterTimestamp?: string): LogModels {
    try {
        const content = fs.readFileSync(filePath, 'utf8');
        const models: string[] = [];
        const subagentModels: string[] = [];
        // Log line timestamp format: "2026-04-19 13:12:00.000"
        const tsRegex = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})/;
        for (const line of content.split('\n')) {
            // Skip lines before the cutoff timestamp (state creation time)
            if (afterTimestamp) {
                const tsMatch = line.match(tsRegex);
                if (tsMatch && tsMatch[1] < afterTimestamp) { continue; }
            }
            // User-selected model: [panel/editAgent]
            const main = line.match(/ccreq:[a-f0-9]+\.copilotmd \| success \| ([^\s]+?)(?:\s+->.*?)? \| \d+ms \| \[panel\/editAgent\]/);
            const mainModel = sanitizeSingleLine(main?.[1]);
            if (mainModel) {
                if (!models.includes(mainModel)) { models.push(mainModel); }
                continue;
            }
            // Sub-agent model: [tool/runSubagent*]
            const sub = line.match(/ccreq:[a-f0-9]+\.copilotmd \| success \| ([^\s]+?)(?:\s+->.*?)? \| \d+ms \| \[tool\/runSubagent[^\]]*\]/);
            const subModel = sanitizeSingleLine(sub?.[1]);
            if (subModel && !subagentModels.includes(subModel) && !models.includes(subModel)) { subagentModels.push(subModel); }
        }
        return { models, subagentModels };
    } catch {
        return { models: [], subagentModels: [] };
    }
}

// ─── OTEL Token Query ────────────────────────────────────────────────────────

export interface TokenTotals {
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    reasoningTokens: number;
}

/**
 * Query the Copilot extension's local OTEL SQLite DB for token usage
 * accumulated during the given VS Code session (chat_session_id),
 * broken down per response model.
 *
 * The DB is created unconditionally on VS Code start; it is populated with
 * span data only when `github.copilot.chat.otel.dbSpanExporter.enabled = true`.
 *
 * Path derivation: hook-handler.js lives at
 *   <globalStorage>/yoavlax.ai-contribution-tracker/copilot-hooks/hook-handler.js
 * The Copilot DB is at:
 *   <globalStorage>/github.copilot-chat/agent-traces.db
 * i.e. two levels up, then into github.copilot-chat/.
 */
export function queryTokensFromOtel(sessionId: string, afterMs: number): Record<string, TokenTotals> | null {
    const dbPath = resolveOtelDbPath();
    if (!dbPath || !fs.existsSync(dbPath)) {
        return null;
    }

    const db = openReadOnlyDb(dbPath);
    if (!db) {
        return null; // no sqlite driver available or DB locked
    }

    try {
        const rows = db.all(
            `SELECT
               response_model                       AS model,
               COALESCE(SUM(input_tokens), 0)       AS inputTokens,
               COALESCE(SUM(output_tokens), 0)      AS outputTokens,
               COALESCE(SUM(cached_tokens), 0)      AS cachedTokens,
               COALESCE(SUM(reasoning_tokens), 0)   AS reasoningTokens
             FROM spans
             WHERE (chat_session_id = ? OR conversation_id = ?)
               AND operation_name  = 'chat'
               AND response_model  IS NOT NULL
               AND start_time_ms  >= ?
             GROUP BY response_model`,
            [sessionId, sessionId, afterMs]
        ) as Array<{ model: string; inputTokens: number; outputTokens: number; cachedTokens: number; reasoningTokens: number }>;

        db.close();

        if (rows.length === 0) {
            return null; // DB present but no data yet (dbSpanExporter disabled or no activity)
        }

        const result: Record<string, TokenTotals> = {};
        for (const row of rows) {
            const model = sanitizeSingleLine(row.model);
            if (model && (row.inputTokens > 0 || row.outputTokens > 0)) {
                result[model] = {
                    inputTokens: row.inputTokens,
                    outputTokens: row.outputTokens,
                    cachedTokens: row.cachedTokens,
                    reasoningTokens: row.reasoningTokens,
                };
            }
        }

        return Object.keys(result).length > 0 ? result : null;
    } catch {
        // Query failed or DB locked — skip silently
        try { db.close(); } catch { /* ignore */ }
        return null;
    }
}

// ─── Marker Formatting ──────────────────────────────────────────────────────

/** A count from (possibly hand-edited) state: only finite non-negative numbers are printed. */
function toCount(value: unknown): number {
    return typeof value === 'number' && isFinite(value) && value > 0 ? value : 0;
}

function formatK(n: number): string {
    return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

/** Sanitized, de-duplicated values of one footer list field. */
function footerList(values: readonly unknown[] | undefined): string[] {
    return unionStrings([], (values ?? []).map(sanitizeSingleLine).filter((v) => v.length > 0));
}

/**
 * The "key: value" parts of the AI footer. Every free-text value is reduced to a
 * single printable line here, whichever path or writer produced the state, so a
 * value can never start a new line (e.g. inject a git trailer).
 */
function markerParts(state: TrackerState): string[] {
    const parts: string[] = [];
    const mainAgents = footerList(state.mainAgentTypes);
    if (mainAgents.length > 0) { parts.push(`Agent mode: ${mainAgents.join(', ')}`); }
    const models = footerList(state.models);
    if (models.length > 0) { parts.push(`Model: ${models.join(', ')}`); }
    const prompts = toCount(state.promptCount);
    if (prompts > 0) { parts.push(`Prompts: ${prompts}`); }
    const subAgents = footerList(state.subagentTypes);
    if (subAgents.length > 0) { parts.push(`Sub-agents mode: ${subAgents.join(', ')}`); }
    const subModels = footerList(state.subagentModels);
    if (subModels.length > 0) { parts.push(`sub-Agent models: ${subModels.join(', ')}`); }
    const subPrompts = toCount(state.subagentCount);
    if (subPrompts > 0) { parts.push(`sub-Agent prompts: ${subPrompts}`); }

    // Token usage per model (transcripts / OTEL DB — only shown when data is available)
    const tokenParts = Object.entries(state.tokensByModel || {}).map(([model, t]) => {
        let s = `${sanitizeSingleLine(model) || 'unknown'}: ${formatK(toCount(t?.inputTokens))} in/${formatK(toCount(t?.outputTokens))} out`;
        if (toCount(t?.cachedTokens) > 0) { s += ` (${formatK(toCount(t.cachedTokens))} cached)`; }
        if (toCount(t?.reasoningTokens) > 0) { s += ` +${formatK(toCount(t.reasoningTokens))} reasoning`; }
        return s;
    });
    if (tokenParts.length > 0) { parts.push(`Tokens: ${tokenParts.join(' | ')}`); }
    return parts;
}

export function formatMarker(state: TrackerState): string {
    const parts = markerParts(state);
    return parts.length > 0 ? `Impacted by AI (${parts.join(' | ')})` : 'Impacted by AI';
}

/** Marker merged into an existing inline-completion ("Inline") flag. */
function formatInlineMarker(state: TrackerState): string {
    const parts = markerParts(state);
    return parts.length > 0 ? `Impacted by AI (Inline + ${parts.join(' | ')})` : 'Impacted by AI (Inline)';
}

/**
 * Eagerly write/update the AI_IMPACT_PENDING flag with current accumulated state.
 * Called at SubagentStop and UserPromptSubmit so the flag is present if a commit
 * happens BEFORE the Stop event fires (which is the common case when the agent
 * runs git-commit as part of its response).
 *
 * Merge rules (same as handleStop):
 * - If flag already contains model info, don't downgrade it.
 * - If flag contains "Inline" marker, merge inline + agent data.
 * - Otherwise overwrite with current state marker.
 */
function writeFlagEagerly(gitDir: string, state: TrackerState): void {
    if (state.pendingSince === null) { return; }
    if (state.promptCount === 0 && state.mainAgentTypes.length === 0 &&
        state.subagentTypes.length === 0 && state.subagentCount === 0) {
        return; // Nothing meaningful to write yet
    }

    const flagPath = getFlagPath(gitDir);
    const newMarker = formatMarker(state);

    if (fs.existsSync(flagPath)) {
        const existing = fs.readFileSync(flagPath, 'utf8').trim();
        // Don't overwrite a flag that already has model info (written by Stop)
        if (existing.includes('Model:')) {
            return;
        }
        if (existing.includes('Inline')) {
            // Merge: inline flag present
            fs.writeFileSync(flagPath, stripInvisibleChars(formatInlineMarker(state)));
        } else {
            fs.writeFileSync(flagPath, stripInvisibleChars(newMarker));
        }
    } else {
        fs.writeFileSync(flagPath, stripInvisibleChars(newMarker));
    }
}

/** Agent work that only a commit may clear: known edits, or work whose recorder does not say what it changed. */
function isWorkConfirmed(state: TrackerState, gitDir: string): boolean {
    if (state.hasEdits) { return true; }
    const flagPath = getFlagPath(gitDir);
    const flag = fs.existsSync(flagPath) ? fs.readFileSync(flagPath, 'utf8') : '';
    // Only the OpenCode plugin writes trailers. It does not maintain `pendingSince`.
    if (flag && (parseFlag(flag)?.coAuthors.length ?? 0) > 0) { return true; }
    if (typeof state.pendingSince === 'number') { return false; }
    if (flag && !isInlineFlag(flag)) { return true; }
    return state.pendingSince === undefined && (hasStateActivity(state) || (state.claudeSessionIds ?? []).length > 0 || (state.hermesSessionIds ?? []).length > 0);
}

/** An agent starts working: its work is pending until Stop finds that nothing was changed. */
function markPending(state: TrackerState, gitDir: string, sessionId: string): void {
    delete state.cleanRepos;
    const createdAt = Date.parse(state.stateCreatedAt);
    const turnStart = latestTurnStart(loadAgentSession(getDataDir(), sessionId));
    if (turnStart === null || isWorkConfirmed(state, gitDir)) { state.hasEdits = true; }
    if (typeof state.pendingSince === 'number') { return; }
    if (state.hasEdits || turnStart === null) {
        state.pendingSince = createdAt;
    } else if (gitDir === getPendingStateDir()) {
        // A commit in one repo says nothing about the others this turn has changed.
        state.pendingSince = turnStart;
    } else {
        const isNewTurn = turnStart >= createdAt;
        state.pendingSince = isNewTurn ? state.leftoverSince ?? turnStart : createdAt;
        // The turn that made the commit may have left files out: a later one still has to find them.
        if (!isNewTurn) { return; }
    }
    delete state.leftoverSince;
}

/** Raw state and flag, to notice that another session wrote them. */
function snapshot(gitDir: string): string {
    return [getStatePath(gitDir), getFlagPath(gitDir)].map((file) => {
        try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
    }).join('\0');
}

/**
 * At the end of a turn: whether it leaves work for a later commit. Without changes a flag
 * would mark the next, unrelated commit. When in doubt, the work stays pending.
 */
function settlePending(state: TrackerState, gitDir: string, cwd: string, sessionId: string): boolean {
    markPending(state, gitDir, sessionId);
    const since = state.pendingSince;
    if (state.hasEdits || typeof since !== 'number' || hasRunningSubagents(getDataDir(), gitDir, sessionId)) { return true; }
    const before = snapshot(gitDir);
    const isPendingDir = gitDir === getPendingStateDir();
    const cleanRepos = isPendingDir ? cleanReposBelow(getDataDir(), cwd, since) : undefined;
    const hasEdits = !isPendingDir && hasEditsSince(gitDir, since);
    if (snapshot(gitDir) !== before) {
        // Another session recorded something during the scan, which can take seconds: keep that.
        for (const key of Object.keys(state)) { Reflect.deleteProperty(state, key); }
        Object.assign(state, loadState(gitDir));
        if (hasEdits) { state.hasEdits = true; }
        return true;
    }
    // The session may have changed any repo, so only those that were checked are ruled out.
    if (isPendingDir) { state.cleanRepos = cleanRepos; return true; }
    state.hasEdits = hasEdits;
    if (!hasEdits) { state.pendingSince = null; }
    return hasEdits;
}

/** The last sub-agent finished after its turn, so there is no Stop to come that settles the work. */
function isSessionDone(sessionId: string): boolean {
    const session = loadAgentSession(getDataDir(), sessionId);
    return session !== null && session.subagents.length === 0 && session.turns.length > 0 && session.turns[session.turns.length - 1].end !== null;
}

// ─── Event Handlers ─────────────────────────────────────────────────────────

/**
 * Agent name for an event source:
 *   Copilot CLI reports "new"                                    → "copilot"
 *   Claude Code reports "startup", "resume", or entrypoint "claude-vscode" → "claude"
 *   ("resume" is sent when a prior Claude Code session is continued with --resume/--continue)
 */
function normalizeSource(rawSource: string | undefined): string | undefined {
    if (rawSource === 'new') { return 'copilot'; }
    if (rawSource === 'startup' || rawSource === 'resume' || rawSource === 'claude-vscode') { return 'claude'; }
    return rawSource || undefined;
}

export function handleSessionStart(input: HookInput, gitDir: string): void {
    const state = loadState(gitDir);
    // Reset active subagent count at session start (safety measure)
    state.activeSubagents = 0;
    // Record session ID for scoping log file searches to correct window
    const sid = input.sessionId || input.session_id;
    if (sid) {
        state.sessionId = sid;
        // Track all sessions since last commit for transcript reading
        if (!state.sessionIds.includes(sid)) {
            state.sessionIds.push(sid);
        }
    }
    const source = normalizeSource(input.source);
    const sanitized = sanitizeSingleLine(source);
    if (sanitized && !state.mainAgentTypes.includes(sanitized)) {
        state.mainAgentTypes.push(sanitized);
    }
    // Persist Claude transcript path if provided at SessionStart (used at CommitMsg time)
    if (input.transcript_path && sid) {
        state.sessionTranscripts[sid] = input.transcript_path;
    }
    saveState(gitDir, state);
}

export function handleUserPromptSubmit(input: HookInput, gitDir: string): void {
    const state = loadState(gitDir);
    const source = normalizeSource(input.source);
    // Only count as user prompt if:
    // 1. No subagent is currently active (VS Code fires UserPromptSubmit for subagent-delegated prompts too)
    // 2. The prompt field is non-empty — VS Code also fires UserPromptSubmit for agentic
    //    tool-result continuations (model re-invocations after a tool call), which have no
    //    user-visible prompt text. Filtering on non-empty prompt avoids double-counting.
    const hasUserText = typeof input.prompt === 'string' && input.prompt.trim().length > 0;
    // A commit clears the session from the state, but the session goes on.
    const sid = input.sessionId || input.session_id;
    if (sid) {
        state.sessionId = sid;
        state.sessionIds = unionStrings(state.sessionIds, [sid]);
        const agent = loadAgentSession(getDataDir(), sid)?.agent;
        if (agent && hasUserText && !source) { state.mainAgentTypes = unionStrings(state.mainAgentTypes, [agent]); }
    }
    if (hasUserText) { markPending(state, gitDir, sid || ''); }
    if (state.activeSubagents === 0 && hasUserText) {
        state.promptCount += 1;
        const sanitized = sanitizeSingleLine(source);
        if (sanitized && !state.mainAgentTypes.includes(sanitized)) {
            state.mainAgentTypes.push(sanitized);
        }
    }
    saveState(gitDir, state);
    // Eagerly write flag so it's present if a commit happens before Stop fires
    writeFlagEagerly(gitDir, state);
}

export function handleSubagentStart(input: HookInput, gitDir: string): void {
    const state = loadState(gitDir);
    const sid = input.sessionId || input.session_id || '';
    markPending(state, gitDir, sid);
    state.activeSubagents += 1;
    state.subagentCount += 1;
    const agentType = sanitizeSingleLine(input.agent_type);
    if (agentType && !state.subagentTypes.includes(agentType)) {
        state.subagentTypes.push(agentType);
    }
    saveState(gitDir, state);
}

export function handleSubagentStop(input: HookInput, gitDir: string): void {
    const state = loadState(gitDir);
    const sid = input.sessionId || input.session_id || '';
    markPending(state, gitDir, sid);
    if (state.activeSubagents > 0) {
        state.activeSubagents -= 1;
    } else {
        // SubagentStart was never received for this agent — count it here instead
        state.subagentCount += 1;
    }
    if (isSessionDone(sid) && !settlePending(state, gitDir, input.cwd || '', sid)) { clearAgentFlag(gitDir); }
    // Capture agent_type here too in case SubagentStart was missed or routed elsewhere
    const agentType = sanitizeSingleLine(input.agent_type);
    if (agentType && !state.subagentTypes.includes(agentType)) {
        state.subagentTypes.push(agentType);
    }
    saveState(gitDir, state);
    // Eagerly write flag so it's present if a commit happens before Stop fires
    writeFlagEagerly(gitDir, state);
}

export function handleStop(input: HookInput, gitDir: string): void {
    const state = loadState(gitDir);
    const turnSessionId = input.sessionId || input.session_id || '';
    if (!settlePending(state, gitDir, input.cwd || '', turnSessionId)) {
        clearAgentFlag(gitDir);
        state.activeSubagents = 0;
        saveState(gitDir, state);
        clearSessionRepo(turnSessionId);
        return;
    }
    const turnAgent = loadAgentSession(getDataDir(), turnSessionId)?.agent;
    if (turnAgent && state.promptCount === 0) { state.mainAgentTypes = unionStrings(state.mainAgentTypes, [turnAgent]); }

    // Extract metadata from Copilot CLI transcript (includes full token data at shutdown)
    const sessionId = input.sessionId || input.session_id || state.sessionId;
    if (sessionId) {
        const cliData = extractFromCliTranscript(sessionId, input.transcript_path || undefined, Date.parse(state.stateCreatedAt));
        for (const m of cliData.models) {
            if (!state.models.includes(m)) { state.models.push(m); }
        }
        // Merge token data from CLI transcript (session.shutdown has authoritative totals)
        if (Object.keys(cliData.tokensByModel).length > 0) {
            for (const [model, t] of Object.entries(cliData.tokensByModel)) {
                // CLI transcript is authoritative — overwrite any partial data
                state.tokensByModel[model] = t;
            }
        }
    }

    // Extract model/tokens from Claude Code transcript (per-turn, no race condition).
    // Always attempt — each reader only understands its own JSONL schema (disjoint type fields),
    // so running both readers against the same path produces no double-counting:
    //   Copilot schema: type:"session.model_change" / "assistant.message" / "session.shutdown"
    //   Claude schema:  type:"assistant" (not "assistant.message")
    if (sessionId) {
        const claudePath = input.transcript_path || state.sessionTranscripts[sessionId] || '';
        const afterMs = new Date(state.stateCreatedAt).getTime();
        const claudeData = extractFromClaudeTranscript(sessionId, claudePath || undefined, afterMs);
        for (const m of claudeData.models) {
            if (!state.models.includes(m)) { state.models.push(m); }
        }
        // Claude transcripts have per-turn totals — authoritative when present
        if (Object.keys(claudeData.tokensByModel).length > 0) {
            for (const [model, t] of Object.entries(claudeData.tokensByModel)) {
                state.tokensByModel[model] = t;
            }
        }
        // Persist path for CommitMsg time (if Stop fires before commit)
        if (claudePath && sessionId) {
            state.sessionTranscripts[sessionId] = claudePath;
        }
    }

    // Legacy: Extract metadata from transcript via generic parser
    if (input.transcript_path) {
        const meta = extractTranscriptMetadata(input.transcript_path);
        if (meta.model && !state.models.includes(meta.model)) {
            state.models.push(meta.model);
        }
        // Use producer as main agent type fallback when no agent data at all
        // e.g. "copilot-agent" → "copilot"
        if (meta.producer && state.mainAgentTypes.length === 0 && state.subagentTypes.length === 0) {
            const agentName = sanitizeSingleLine(meta.producer.replace(/-agent$/, ''));
            if (agentName) { state.mainAgentTypes.push(agentName); }
        }
    }

    // Add any models found in the VS Code Copilot Chat log file (scoped to session by session_id)
    // Use stateCreatedAt as cutoff so we only pick up models used since the state was (re)created
    const afterTs = isoToLogTimestamp(state.stateCreatedAt);
    const logModels = extractModelFromCopilotLog(undefined, sessionId, afterTs);
    for (const m of logModels.models) {
        if (!state.models.includes(m)) { state.models.push(m); }
    }
    for (const m of logModels.subagentModels) {
        if (!state.subagentModels.includes(m)) { state.subagentModels.push(m); }
    }

    // Query OTEL SQLite DB for actual token usage (requires dbSpanExporter.enabled)
    // Accumulate into tokensByModel so multi-session commits show full totals
    // Scope to spans after stateCreatedAt so previous sessions/commits don't bleed in
    if (sessionId) {
        const afterMs = new Date(state.stateCreatedAt).getTime();
        const tokensByModel = queryTokensFromOtel(sessionId, afterMs);
        if (tokensByModel) {
            for (const [model, t] of Object.entries(tokensByModel)) {
                const existing = state.tokensByModel[model];
                if (existing) {
                    existing.inputTokens     += t.inputTokens;
                    existing.outputTokens    += t.outputTokens;
                    existing.cachedTokens    += t.cachedTokens;
                    existing.reasoningTokens += t.reasoningTokens;
                } else {
                    state.tokensByModel[model] = { ...t };
                }
            }
        }
    }

    // Only write flag if there was actual activity
    if (state.promptCount > 0 || state.mainAgentTypes.length > 0 || state.subagentTypes.length > 0 || state.subagentCount > 0) {
        const flagPath = getFlagPath(gitDir);
        const newMarker = formatMarker(state);

        // Check for existing flag (from inline tracking)
        if (fs.existsSync(flagPath)) {
            const existing = fs.readFileSync(flagPath, 'utf8').trim();
            if (existing.includes('Inline')) {
                // Merge: prepend Inline to our agent info
                fs.writeFileSync(flagPath, stripInvisibleChars(formatInlineMarker(state)));
            } else {
                // Overwrite with latest agent data
                fs.writeFileSync(flagPath, stripInvisibleChars(newMarker));
            }
        } else {
            fs.writeFileSync(flagPath, stripInvisibleChars(newMarker));
        }
    }

    // Reset active subagent tracking (session is ending)
    state.activeSubagents = 0;

    // Save final state (keeps accumulating until commit-msg hook cleans up)
    saveState(gitDir, state);

    // Clean up session-to-repo mapping
    const stopSessionId = input.sessionId || input.session_id || state.sessionId || '';
    if (stopSessionId) { clearSessionRepo(stopSessionId); }
}

/**
 * Reset state after a commit has consumed it. Preserves session routing fields
 * so that late-arriving Stop events (with tokens) can still be routed correctly.
 * The next commit will only see data accumulated after this reset.
 */
function resetStateAfterCommit(gitDir: string, currentState: TrackerState): void {
    // Preserved: subagents still running. Sessions re-register on their next prompt.
    const { activeSubagents, pendingSince } = currentState;
    const since = currentState.leftoverSince ?? (pendingSince === undefined ? Date.parse(currentState.stateCreatedAt) : pendingSince);
    const leftover = since !== null && hasLeftoversSince(gitDir, since) ? { leftoverSince: since } : {};
    saveState(gitDir, { ...emptyState(), activeSubagents, ...leftover });
}

function emptyState(): TrackerState {
    const now = new Date().toISOString();
    return {
        promptCount: 0,
        subagentCount: 0,
        mainAgentTypes: [],
        subagentTypes: [],
        activeSubagents: 0,
        models: [],
        subagentModels: [],
        sessionId: null,
        sessionIds: [],
        sessionTranscripts: {},
        stateCreatedAt: now, // only activity after this point counts
        lastUpdated: now,
        tokensByModel: {},
        claudeSessionIds: [],
        hermesSessionIds: [],
    };
}

/** Drop the agent part of a pending flag, keeping accepted inline suggestions. */
function clearAgentFlag(gitDir: string): void {
    const flagPath = getFlagPath(gitDir);
    if (!fs.existsSync(flagPath)) { return; }
    if (isInlineFlag(fs.readFileSync(flagPath, 'utf8'))) {
        fs.writeFileSync(flagPath, 'Impacted by AI (Inline)');
    } else {
        fs.unlinkSync(flagPath);
    }
}

function isInlineFlag(flag: string): boolean {
    return flag.includes('(Inline');
}

/** The commit message already carries an AI marker: never stack a second one. */
function commitMessageHasMarker(input: HookInput): boolean {
    if (!input.msgFile) { return false; }
    try {
        return findMarker(fs.readFileSync(path.resolve(input.cwd || '.', input.msgFile), 'utf8')) !== null;
    } catch {
        return false;
    }
}

/** Something a commit can be attributed to. A session that only started has done nothing yet. */
function hasStateActivity(state: TrackerState): boolean {
    return state.promptCount > 0 || state.subagentCount > 0 || state.subagentTypes.length > 0;
}

/**
 * A session whose transcripts/record cannot be read must not break the commit
 * hook: a Claude-env commit still gets at least the minimal Claude marker.
 */
function consumeClaudeSessionSafely(sessionId: string, nowMs: number): AgentActivity {
    try {
        return consumeClaudeSession(getDataDir(), sessionId, nowMs);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`AI Commit Tracker: could not read Claude session ${sessionId}: ${message}\n`);
        return emptyActivity();
    }
}

/** Activity of the Hermes sessions since their last commit; `known` is false when a database could not be read. */
function consumeHermesSessions(sessionIds: string[], nowMs: number): { activity: AgentActivity; known: boolean } {
    const results = sessionIds.map((sid) => collectHermesActivity(getDataDir(), sid, nowMs));
    return {
        activity: results.reduce<AgentActivity>((acc, activity) => activity ? mergeActivity(acc, activity) : acc, emptyActivity()),
        known: !results.includes(null),
    };
}

/** Fold the activity read from an agent's own session records into the marker state. */
function withAgentActivity(state: TrackerState, agent: 'claude' | 'hermes', activity: AgentActivity): TrackerState {
    return {
        ...state,
        mainAgentTypes: unionStrings(state.mainAgentTypes, [agent]),
        models: unionStrings(state.models, activity.mainModels),
        promptCount: state.promptCount + activity.promptCount,
        subagentTypes: unionStrings(state.subagentTypes, activity.subagentTypes),
        subagentModels: unionStrings(state.subagentModels, activity.subagentModels),
        subagentCount: state.subagentCount + activity.subagentCount,
        tokensByModel: mergeTokens(state.tokensByModel, activity.tokensByModel),
    };
}

/** Activity of an earlier, failed attempt of the same commit plus what happened since. */
function mergeStates(previous: TrackerState, state: TrackerState): TrackerState {
    return {
        ...state,
        promptCount: previous.promptCount + state.promptCount,
        subagentCount: previous.subagentCount + state.subagentCount,
        mainAgentTypes: unionStrings(previous.mainAgentTypes, state.mainAgentTypes),
        subagentTypes: unionStrings(previous.subagentTypes, state.subagentTypes),
        models: unionStrings(previous.models, state.models),
        subagentModels: unionStrings(previous.subagentModels, state.subagentModels),
        tokensByModel: mergeTokens(previous.tokensByModel, state.tokensByModel),
    };
}

/**
 * The marker for the commit being made in this repo, or null for a human commit.
 *
 * Claude Code sessions are attributed from their transcripts: the session running
 * `git commit` (any repo or worktree) plus sessions recorded in this repo's state.
 * Each session only contributes activity since its watermark, which is then advanced.
 * Hermes sessions work the same way, read from Hermes's database.
 * Other agents use the repo state, or their session record when the state is already
 * consumed by an earlier commit or was recorded in another repo.
 */
function collectStamp(gitDir: string, cwd: string, previous?: Stamp<TrackerState>): Stamp<TrackerState> | null {
    const readFlag = (): string => {
        try { return fs.readFileSync(getFlagPath(gitDir), 'utf8'); } catch { return ''; }
    };
    const inline = isInlineFlag(readFlag()) || (previous !== undefined && isInlineFlag(previous.marker));
    const agent = findCommitAgent(getDataDir(), gitDir, cwd);
    const repoState = loadPendingState(gitDir, agent);
    const repoClaudeIds = repoState.claudeSessionIds ?? [];
    const state = loadCommitState(gitDir, agent, repoState);
    const flag = readFlag() ? parseFlag(readFlag()) : null;

    const agentClaudeId = agent?.agent === 'claude' ? agent.sessionId : null;
    const claudeIds = unionStrings(agentClaudeId ? [agentClaudeId] : [], unionStrings(repoClaudeIds, state.claudeSessionIds ?? []))
        .filter((sid) => CLAUDE_SESSION_ID_RE.test(sid));
    const nowMs = Date.now();
    const claude = claudeIds.reduce((acc, sid) => mergeActivity(acc, consumeClaudeSessionSafely(sid, nowMs)), emptyActivity());

    const isHermes = agent?.agent === 'hermes';
    const hermesIds = unionStrings(isHermes && agent.sessionId ? [agent.sessionId] : [],
        unionStrings(repoState.hermesSessionIds ?? [], state.hermesSessionIds ?? []));
    const { activity: hermes, known: isHermesKnown } = consumeHermesSessions(hermesIds, nowMs);
    const hasHermes = isHermes || hasActivity(hermes) || !isHermesKnown;

    let result = state;
    if (agent && !agentClaudeId && !isHermes && !hasStateActivity(state)) {
        result = {
            ...state,
            mainAgentTypes: unionStrings(state.mainAgentTypes, [agent.agent]),
            models: agent.sessionId ? unionStrings(state.models, extractFromCliTranscript(agent.sessionId).models) : state.models,
            sessionId: agent.sessionId,
        };
    }
    // Handlers of older versions counted Claude prompts in the repo state too: those are already in `claude`.
    const countedTwice = hasActivity(claude) && state.sessionIds.length > 0 &&
        state.sessionIds.every((sid) => claudeIds.includes(sid)) && state.mainAgentTypes.every((type) => type === 'claude');
    const attributed = agent !== null || hasActivity(claude) || hasHermes || hasStateActivity(state);
    if (!attributed && !flag) { return previous ?? null; }
    if (countedTwice) { result = emptyState(); } else if (attributed) { result = refreshRepoState(result, new Set(claudeIds)); }
    if (agentClaudeId || hasActivity(claude)) { result = withAgentActivity(result, 'claude', claude); }
    if (hasHermes) { result = withAgentActivity(result, 'hermes', hermes); }

    const coAuthors = unionStrings(previous?.coAuthors ?? [], flag?.coAuthors ?? []);
    // A flag with trailers was written by the OpenCode plugin, which knows its own details best.
    if (flag && !previous && !hasActivity(claude) && !hasHermes && (!attributed || flag.coAuthors.length > 0)) {
        return { marker: stripInvisibleChars(flag.marker), coAuthors, state: result };
    }
    if (previous) { result = mergeStates(previous.state, result); }
    return { marker: stripInvisibleChars(inline ? formatInlineMarker(result) : formatMarker(result)), coAuthors, state: result };
}

/** Prepare the AI_IMPACT_PENDING flag for hooks that stamp it themselves. */
export function handleCommitMsg(input: HookInput, gitDir: string): void {
    if (commitMessageHasMarker(input) || isReplay(gitDir) || isGenerated(gitDir, input.commitSource)) { return; }
    const state = loadState(gitDir);
    const stamp = collectStamp(gitDir, input.cwd || '.');
    if (stamp) {
        fs.writeFileSync(getFlagPath(gitDir), [stamp.marker, ...stamp.coAuthors].join('\n'));
    }
    resetStateAfterCommit(gitDir, state);
}

/** Entry point of the git hooks: edits the commit message file in place. */
export function handleGitHook(event: GitHookEvent, call: { gitDir: string; msgFile: string; source?: string; cwd: string }): void {
    const { gitDir, cwd } = call;
    runGitHook<TrackerState>(event, call, {
        agent: () => envAgent(getDataDir()),
        collect: (previous) => collectStamp(gitDir, cwd, previous),
        consume: () => {
            resetStateAfterCommit(gitDir, loadState(gitDir));
            fs.rmSync(getFlagPath(gitDir), { force: true });
        },
    });
}

/** State of turns that changed no files only counts for a commit an agent contributed to. */
function loadPendingState(gitDir: string, agent: CommitAgent | null): TrackerState {
    const state = loadState(gitDir);
    return state.pendingSince === null && !agent ? emptyState() : state;
}

/** Repo state for this commit, falling back to pending (no-repo Copilot CLI) or misplaced state. */
function loadCommitState(gitDir: string, agent: CommitAgent | null, repoState: TrackerState): TrackerState {
    let state = repoState;

    // If local state is empty, check for pending state from Copilot CLI events
    // that arrived with no git repo context (cwd was homedir/system32).
    if (!hasStateActivity(state)) {
        const pendingDir = getPendingStateDir();
        const pendingStatePath = getStatePath(pendingDir);
        const pendingState = loadState(pendingDir);
        const isUnrelated = !agent && (pendingState.cleanRepos ?? []).includes(canonicalPath(gitDir));
        if (fs.existsSync(pendingStatePath) && !isUnrelated) {
            if (pendingState.promptCount > 0 || pendingState.mainAgentTypes.length > 0 ||
                pendingState.subagentCount > 0 || pendingState.subagentTypes.length > 0) {
                // Merge pending models into existing local state (if any)
                // then override with pending counts/types
                state = pendingState;
                delete state.cleanRepos;
                if (state.models.length === 0) {
                    // Preserve any models extracted by a previous Stop event
                    const localModels = loadState(gitDir).models;
                    if (localModels.length > 0) {
                        state.models = localModels;
                    }
                }
                saveState(gitDir, state);
                writeFlagEagerly(gitDir, state);
            }
            // Clean up pending state (consumed or empty)
            try { fs.unlinkSync(pendingStatePath); } catch { /* ok */ }
            try { fs.unlinkSync(getFlagPath(pendingDir)); } catch { /* ok */ }
        }
    }

    if (!hasStateActivity(state)) {
        state = migrateStateFromOtherRepos(gitDir, agent) ?? state;
    }

    return state;
}

/**
 * Refresh the repo-state (non-Claude: Copilot CLI / VS Code / legacy) data at
 * commit time: transcripts, Copilot Chat log models and live OTEL tokens.
 * Sessions attributed through the Claude watermark path are skipped here so
 * their transcripts are never read twice.
 */
function refreshRepoState(state: TrackerState, claudeIds: Set<string>): TrackerState {
    // Stop already populated token data, or there is no session to query.
    if (Object.keys(state.tokensByModel).length > 0 || !state.sessionId) { return state; }

    let models = state.models;
    let subagentModels = state.subagentModels;
    let tokensByModel = state.tokensByModel;
    const transcriptSessionIds = (state.sessionIds.length > 0 ? state.sessionIds : [state.sessionId])
        .filter((sid) => !claudeIds.has(sid));

    // Copilot CLI transcripts: ~/.copilot/session-state/<id>/events.jsonl
    for (const sid of transcriptSessionIds) {
        const cliData = extractFromCliTranscript(sid, undefined, Date.parse(state.stateCreatedAt));
        models = unionStrings(models, cliData.models);
        tokensByModel = mergeTokens(tokensByModel, cliData.tokensByModel);
    }

    // Claude transcripts recorded by older hook versions (scoped by stateCreatedAt)
    const claudeAfterMs = new Date(state.stateCreatedAt).getTime();
    for (const sid of transcriptSessionIds) {
        const claudeData = extractFromClaudeTranscript(sid, state.sessionTranscripts[sid] || undefined, claudeAfterMs);
        models = unionStrings(models, claudeData.models);
        tokensByModel = mergeTokens(tokensByModel, claudeData.tokensByModel);
    }

    // Fallback: models from the VS Code Copilot Chat log
    if (models.length === 0) {
        const logModels = extractModelFromCopilotLog(undefined, state.sessionId, isoToLogTimestamp(state.stateCreatedAt));
        models = unionStrings(models, logModels.models);
        subagentModels = unionStrings(subagentModels, logModels.subagentModels);
    }

    // Live OTEL token usage (session still active, Stop hasn't fired) is authoritative.
    const otelTokens = queryTokensFromOtel(state.sessionId, new Date(state.stateCreatedAt).getTime());
    return { ...state, models, subagentModels, tokensByModel: otelTokens ?? tokensByModel };
}

// ─── Main Dispatch ───────────────────────────────────────────────────────────

type SessionKey = 'claudeSessionIds' | 'hermesSessionIds';
interface SessionEvent { name: string; sessionId: string; cwd: string }

/**
 * Record "session X of this agent touched this repo" (idempotent; no counters). The
 * read-modify-write runs under a per-repo lock so concurrent sessions never
 * drop each other's registration.
 */
function recordRepoEvent(gitDir: string, key: SessionKey, event: SessionEvent): void {
    withFileLock(`${getStatePath(gitDir)}.lock`, () => {
        const state = loadState(gitDir);
        const before = JSON.stringify(state);
        markPending(state, gitDir, event.sessionId);
        const mayBeDone = event.name === 'Stop' || (event.name === 'SubagentStop' && isSessionDone(event.sessionId));
        // After a commit consumed the turn, the agent's closing message alone leaves nothing pending.
        if (!mayBeDone || settlePending(state, gitDir, event.cwd, event.sessionId)) {
            state[key] = unionStrings(state[key] ?? [], [event.sessionId]);
        } else {
            clearAgentFlag(gitDir);
        }
        if (JSON.stringify(state) !== before) { saveState(gitDir, state); }
    });
}

/** Record an event in the repo it came from. The end of a turn also settles the other repos that turn was in. */
function recordSessionEvent(gitDir: string | null, key: SessionKey, event: SessionEvent): void {
    if (event.name === 'SessionStart') { return; }
    if (gitDir) { recordRepoEvent(gitDir, key, event); }
    if (event.name !== 'Stop' && !(event.name === 'SubagentStop' && isSessionDone(event.sessionId))) { return; }
    for (const other of loadAgentSession(getDataDir(), event.sessionId)?.turnGitDirs ?? []) {
        if (other !== gitDir && fs.existsSync(other)) { recordRepoEvent(other, key, event); }
    }
}

/**
 * Agent events that belong to a Claude Code session never feed repo counters:
 * at commit time the session transcripts are the source of truth.
 *  - Claude's own hook events only record "session X touched repo Y", which is
 *    needed to attribute commits made outside Claude (no Claude env).
 *  - Any other agent started from inside a Claude session (e.g. `copilot` CLI run
 *    via Claude's Bash tool, which inherits CLAUDECODE/CLAUDE_CODE_SESSION_ID) is
 *    recorded against that Claude session and folded in as a sub-agent.
 * Returns true when the event was fully handled here.
 */
function routeClaudeContextEvent(input: HookInput): boolean {
    const payloadSessionId = input.sessionId || input.session_id || '';
    const envSessionId = getClaudeEnvSessionId();
    const isClaudeEvent = isClaudeTranscriptPath(input.transcript_path) ||
        (envSessionId !== null && payloadSessionId === envSessionId);
    if (isClaudeEvent) {
        const gitDir = input.gitDir || (input.cwd ? findGitDir(input.cwd) : null);
        if (!CLAUDE_SESSION_ID_RE.test(payloadSessionId)) { return true; }
        const name = input.hookEventName || input.hook_event_name || '';
        recordAgentEvent(getDataDir(), { name, sessionId: payloadSessionId, cwd: input.cwd || '', gitDir, agent: 'claude' });
        recordSessionEvent(gitDir, 'claudeSessionIds', { name, sessionId: payloadSessionId, cwd: input.cwd || '' });
        return true;
    }
    if (envSessionId !== null) {
        recordNestedCopilotSession(getDataDir(), envSessionId, payloadSessionId);
        return true;
    }
    return false;
}

/** What a Hermes hook sends. It also holds the whole conversation, which must never be stored or logged. */
interface HermesPayload {
    hook_event_name?: unknown;
    session_id?: unknown;
    extra?: { platform?: unknown; terminal_cwd?: unknown };
}

/** Record a Hermes hook event; everything else about the session is read from Hermes's database at commit time. */
export function handleHermesHook(payload: HermesPayload): void {
    const name = HERMES_EVENTS[String(payload.hook_event_name)];
    // A sub-agent reports its own turns too, but the work belongs to the session that started it.
    if (!name || typeof payload.session_id !== 'string' || payload.extra?.platform === 'subagent') { return; }
    const home = hermesHome();
    const sessionId = hermesRootSession(home, payload.session_id);
    if (!sessionId) { return; }
    let folder = payload.extra?.terminal_cwd;
    if (typeof folder === 'string' && process.platform === 'win32') { folder = folder.replace(/^\/([a-z])(?=\/|$)/i, '$1:'); } // Git Bash
    const cwd = typeof folder === 'string' && path.isAbsolute(folder) && fs.existsSync(folder) ? folder : '';
    const gitDir = cwd ? findGitDir(cwd) : null;
    rememberHermesHome(getDataDir(), sessionId, home);
    // A chat session runs in the home folder: that does not make every repo below it Hermes's work.
    const isAboveEverything = cwd !== '' && !gitDir && isInside(os.homedir(), cwd);
    recordAgentEvent(getDataDir(), { name, sessionId, cwd: isAboveEverything ? '' : cwd, gitDir, agent: 'hermes' });
    recordSessionEvent(gitDir, 'hermesSessionIds', { name, sessionId, cwd });
}

export function dispatch(input: HookInput): { continue: boolean } {
    const isCommitMsg = (input.hookEventName || input.hook_event_name) === 'CommitMsg';
    if (!isCommitMsg && routeClaudeContextEvent(input)) {
        return { continue: true };
    }

    // Allow the commit-msg shell hook to supply gitDir directly (avoids cwd resolution
    // issues when the hook runs in Git's POSIX shell on Windows)
    let gitDir = input.gitDir || findGitDir(input.cwd);
    const sessionId = input.sessionId || input.session_id || '';

    // Fallback: Check session-to-repo mapping
    if (!gitDir && sessionId) {
        gitDir = lookupSessionRepo(sessionId);
    }

    // If we resolved gitDir directly from cwd or session-map, save it
    if (gitDir && sessionId) {
        saveSessionRepo(sessionId, gitDir);
    }

    // Normalize: VS Code sends snake_case, docs show camelCase — accept both
    const eventName = input.hookEventName || input.hook_event_name || '';

    if (!isCommitMsg && sessionId) {
        const agent = eventName === 'SessionStart' ? normalizeSource(input.source) : undefined;
        recordAgentEvent(getDataDir(), { name: eventName, sessionId, cwd: input.cwd || '', gitDir, agent });
    }

    // For non-CommitMsg events without a git repo: store in pending state.
    // This happens when Copilot CLI fires events from homedir/system32.
    // The pending state will be consumed at CommitMsg time when the correct
    // repo is known from the commit-msg shell hook.
    const targetDir = gitDir || getPendingStateDir();

    switch (eventName) {
        case 'SessionStart':
            handleSessionStart(input, targetDir);
            break;
        case 'UserPromptSubmit':
            handleUserPromptSubmit(input, targetDir);
            break;
        case 'SubagentStart':
            handleSubagentStart(input, targetDir);
            break;
        case 'SubagentStop':
            handleSubagentStop(input, targetDir);
            break;
        case 'Stop':
            handleStop(input, targetDir);
            break;
        case 'CommitMsg':
            if (gitDir) {
                handleCommitMsg(input, gitDir);
            }
            break;
        default:
            // Unknown event — ignore
            break;
    }

    return { continue: true };
}

// ─── CLI Entry Point ─────────────────────────────────────────────────────────

/** Entry point of the Hermes hooks. Always succeeds: nothing here may disturb the agent. */
export function runHermesHook(): void {
    try {
        handleHermesHook(JSON.parse(fs.readFileSync(0, 'utf8')) as HermesPayload);
    } catch { /* attribution data only */ }
    process.stdout.write('{}');
}

function main(): void {
    const [event, gitDir, msgFile, source] = process.argv.slice(2);
    const gitHook = GIT_HOOK_EVENTS.find((name) => name === event);
    if (gitHook) {
        // A failure exits non-zero, so the shell hook can fall back to the pending flag.
        handleGitHook(gitHook, { gitDir, msgFile, source, cwd: process.cwd() });
        return;
    }

    if (event === 'hermes-hook') {
        runHermesHook();
        return;
    }

    let inputData = '';

    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
        inputData += chunk;
    });

    process.stdin.on('end', () => {
        try {
            const input: HookInput = JSON.parse(inputData);
            // Debug log: payload fields for diagnostics (prompt text is never logged)
            try {
                const debugLogPath = path.join(os.tmpdir(), 'ai-commit-tracker-debug.log');
                const eventName = input.hookEventName || input.hook_event_name || '?';
                const { prompt: _prompt, ...loggable } = input;
                const logLine = `[${new Date().toISOString()}] ${eventName} ${JSON.stringify(loggable)}\n`;
                fs.appendFileSync(debugLogPath, logLine);
            } catch { /* never break hook execution for logging */ }
            const result = dispatch(input);
            process.stdout.write(JSON.stringify(result));
            process.exit(0);
        } catch (error) {
            // Non-blocking: exit with code 1 (warning), don't block the agent
            const message = error instanceof Error ? error.message : String(error);
            process.stderr.write(`AI Commit Tracker hook error: ${message}\n`);
            process.exit(1);
        }
    });
}

// Only run main when executed directly (not imported for testing)
if (typeof require !== "undefined" && typeof module !== "undefined" && require.main === module) {
    main();
}
