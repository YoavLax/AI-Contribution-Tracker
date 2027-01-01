/**
 * Which agent session, if any, a commit belongs to.
 *
 * Pending per-repo state covers the first commit after a prompt. Further commits of
 * the same turn, and commits in other repos or worktrees, are recognised here:
 *  - the commit is run by the agent itself (its environment says so), or
 *  - a staged file was modified during a recorded turn of a session that covers the repo.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { getClaudeEnvSessionId } from './claude-session';
import { getHermesEnv, lastHermesPrompt } from './hermes-session';
import { withFileLock } from './file-lock';
import { canonicalPath, commonDirOf, isInside, resolveDotGit, worktreeOf } from './git-dir';
import { writeFileAtomic } from './hook-utils';

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_TURNS = 50;
const SESSION_TTL_MS = 7 * 24 * 3600_000;
/** A turn without a Stop event (cancelled, crashed) stops counting this long after its last event. */
const OPEN_TURN_TTL_MS = 12 * 3600_000;
/** A sub-agent whose end was never reported (cancelled, crashed) stops counting this long after its start. */
const SUBAGENT_TTL_MS = 3600_000;
const MTIME_SLACK_MS = 1000;
const MAX_FILES = 5000;
const MAX_CHILD_REPOS = 20;

export interface AgentTurn {
    start: number;
    end: number | null;
}

export interface AgentSession {
    /** Empty when the agent did not identify itself. */
    agent: string;
    cwd: string;
    gitDir: string | null;
    /** Every repo the current or latest turn reported from: agents change folder while they work. */
    turnGitDirs: string[];
    lastEvent: number;
    turns: AgentTurn[];
    /** Start times of the sub-agents still running; they can outlive the turn that started them. */
    subagents: number[];
}

export interface CommitAgent {
    agent: string;
    sessionId: string | null;
}

// ─── Session records ─────────────────────────────────────────────────────────

function sessionsDir(dataDir: string): string {
    return path.join(dataDir, 'agent-sessions');
}

export function loadAgentSession(dataDir: string, sessionId: string): AgentSession | null {
    if (!SESSION_ID_RE.test(sessionId)) { return null; }
    try {
        const raw = JSON.parse(fs.readFileSync(path.join(sessionsDir(dataDir), `${sessionId}.json`), 'utf8')) as Partial<AgentSession>;
        return {
            agent: typeof raw.agent === 'string' ? raw.agent : '',
            cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
            gitDir: typeof raw.gitDir === 'string' ? raw.gitDir : null,
            turnGitDirs: Array.isArray(raw.turnGitDirs) ? raw.turnGitDirs.filter((dir) => typeof dir === 'string') : [],
            lastEvent: typeof raw.lastEvent === 'number' ? raw.lastEvent : 0,
            turns: Array.isArray(raw.turns) ? raw.turns.filter((t) => typeof t?.start === 'number') : [],
            subagents: Array.isArray(raw.subagents) ? raw.subagents.filter((start) => Date.now() - start < SUBAGENT_TTL_MS) : [],
        };
    } catch {
        return null;
    }
}

function pruneSessions(dir: string, now: number): void {
    for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        try { if (now - fs.statSync(file).mtimeMs > SESSION_TTL_MS) { fs.unlinkSync(file); } } catch { /* already gone */ }
    }
}

/** Record a hook event of an agent session: where it works and when its turns ran. */
export function recordAgentEvent(dataDir: string, event: {
    name: string; sessionId: string; cwd: string; gitDir: string | null; agent?: string;
}): void {
    if (!SESSION_ID_RE.test(event.sessionId)) { return; }
    const dir = sessionsDir(dataDir);
    const file = path.join(dir, `${event.sessionId}.json`);
    try {
        fs.mkdirSync(dir, { recursive: true });
        const now = Date.now();
        if (event.name === 'SessionStart') { pruneSessions(dir, now); }
        withFileLock(`${file}.lock`, () => {
            const prev = loadAgentSession(dataDir, event.sessionId);
            const turns = (prev?.turns ?? []).map((t) => ({ ...t }));
            const open = turns.length > 0 && turns[turns.length - 1].end === null ? turns[turns.length - 1] : null;
            if (event.name === 'UserPromptSubmit' && !open) { turns.push({ start: now, end: null }); }
            if (event.name === 'Stop' && open) { open.end = now; }
            const subagents = [...prev?.subagents ?? []];
            const isNewTurn = event.name === 'UserPromptSubmit' && !open && subagents.length === 0;
            const turnGitDirs = new Set(isNewTurn ? [] : prev?.turnGitDirs);
            if (event.gitDir) { turnGitDirs.add(event.gitDir); }
            if (event.name === 'SubagentStart') { subagents.push(now); }
            if (event.name === 'SubagentStop') { subagents.pop(); } // the newest: one that never reported its end has to expire
            writeFileAtomic(file, JSON.stringify({
                agent: event.agent || prev?.agent || '',
                cwd: event.cwd || prev?.cwd || '',
                gitDir: event.gitDir ?? prev?.gitDir ?? null,
                turnGitDirs: [...turnGitDirs],
                lastEvent: now,
                turns: turns.slice(-MAX_TURNS),
                subagents,
            }));
        });
    } catch { /* attribution data only: never break the agent */ }
}

/** Start of the session's latest turn (still open, or just closed), or null. */
export function latestTurnStart(session: AgentSession | null): number | null {
    return session && session.turns.length > 0 ? session.turns[session.turns.length - 1].start : null;
}

function recentSessions(dataDir: string): Array<{ id: string; session: AgentSession }> {
    let names: string[];
    try { names = fs.readdirSync(sessionsDir(dataDir)); } catch { return []; }
    return names.filter((name) => name.endsWith('.json'))
        .map((name) => ({ id: name.slice(0, -'.json'.length), session: loadAgentSession(dataDir, name.slice(0, -'.json'.length)) }))
        .filter((e): e is { id: string; session: AgentSession } => e.session !== null && Date.now() - e.session.lastEvent < SESSION_TTL_MS)
        .sort((a, b) => b.session.lastEvent - a.session.lastEvent);
}

/** Git dirs in which recorded sessions ran. */
export function sessionGitDirs(dataDir: string): string[] {
    return recentSessions(dataDir).flatMap(({ session }) => session.gitDir ? [session.gitDir] : []);
}

// ─── Modified files ──────────────────────────────────────────────────────────

/** NUL-separated git output, or null when git failed. */
function gitList(cwd: string, args: string[], env: NodeJS.ProcessEnv): string[] | null {
    try {
        return execFileSync('git', ['--no-optional-locks', ...args], {
            cwd, env, encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
        }).split('\0').filter((s) => s.length > 0);
    } catch {
        return null;
    }
}

function mtimes(root: string, files: string[]): number[] {
    return files.slice(0, MAX_FILES).flatMap((file) => {
        try { return [fs.lstatSync(path.join(root, file)).mtimeMs]; } catch { return []; }
    });
}

/** When `file` last changed, also by chmod or a copy that keeps the old mtime; for a deleted one, when its folder did. */
function changeTime(root: string, file: string): number {
    for (let target = path.join(root, file); ; target = path.dirname(target)) {
        try {
            const { mtimeMs, ctimeMs } = fs.lstatSync(target);
            return Math.max(mtimeMs, ctimeMs);
        } catch { if (target === path.dirname(target)) { return 0; } }
    }
}

function isStashedSince(gitDir: string, sinceMs: number): boolean {
    try { return fs.statSync(path.join(commonDirOf(gitDir), 'logs', 'refs', 'stash')).mtimeMs >= sinceMs; } catch { return false; }
}

/** NUL-separated `git status` entries, or null when they cannot be told. */
function statusEntries(root: string, env: NodeJS.ProcessEnv): string[] | null {
    const entries = gitList(root, ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames'], env);
    return entries && entries.length <= MAX_FILES ? entries : null;
}

/** The submodule's checked-out commit changed: by a commit, pull or `git submodule update`. */
function hasMovedSince(gitDir: string, sinceMs: number): boolean {
    return ['HEAD', path.join('logs', 'HEAD')].some((name) => changeTime(gitDir, name) >= sinceMs - MTIME_SLACK_MS);
}

function isEntryChangedSince(root: string, entry: string, sinceMs: number): boolean {
    const file = entry.slice(3);
    // A nested repo or submodule: the folder's own time says nothing about the files in it.
    const nested = resolveDotGit(path.join(root, file));
    if (nested) {
        return hasEditsSince(nested, sinceMs, path.join(root, file)) || (!entry.startsWith('??') && hasMovedSince(nested, sinceMs));
    }
    return changeTime(root, file) >= sinceMs - MTIME_SLACK_MS;
}

/**
 * Moving a folder does not touch the files in it, so the folder's own time counts too. Not for
 * folders with tracked files: their time changes with every other file added or removed there.
 */
function isUntrackedFolderChangedSince(root: string, entries: string[], sinceMs: number, env: NodeJS.ProcessEnv): boolean {
    const files = entries.filter((entry) => entry.startsWith('??') && entry.slice(3, -1).includes('/')).map((entry) => entry.slice(3));
    if (files.length === 0) { return false; }
    const untracked = gitList(root, ['ls-files', '--others', '--directory', '--exclude-standard', '-z'], env);
    if (!untracked) { return true; }
    const tops = new Set(untracked.filter((name) => name.endsWith('/')).map((name) => name.slice(0, -1)));
    const folders = new Set<string>();
    for (const file of files) {
        const parents = file.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'));
        const top = parents.findIndex((folder) => tops.has(folder));
        if (top !== -1) { parents.slice(top).forEach((folder) => folders.add(folder)); }
    }
    return [...folders].some((folder) => changeTime(root, folder) >= sinceMs - MTIME_SLACK_MS);
}

/** Uncommitted files of the worktree were changed, deleted or stashed since `sinceMs`. True when that cannot be told. */
export function hasEditsSince(gitDir: string, sinceMs: number, root = worktreeOf(gitDir)): boolean {
    if (!root || isStashedSince(gitDir, sinceMs)) { return true; }
    // A hook's GIT_DIR / GIT_INDEX_FILE point at the repo being committed, not necessarily this one.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(DIR|INDEX_FILE|WORK_TREE|PREFIX|COMMON_DIR)$/.test(key)));
    const entries = statusEntries(root, env);
    return !entries || entries.some((entry) => isEntryChangedSince(root, entry, sinceMs)) || isUntrackedFolderChangedSince(root, entries, sinceMs, env);
}

/** Called by the hook of a commit: files changed since `sinceMs` that are not part of it. */
export function hasLeftoversSince(gitDir: string, sinceMs: number): boolean {
    const root = worktreeOf(gitDir);
    const entries = root ? statusEntries(root, process.env)?.filter((entry) => entry[1] !== ' ') : null;
    return !root || !entries || entries.some((entry) => isEntryChangedSince(root, entry, sinceMs)) || isUntrackedFolderChangedSince(root, entries, sinceMs, process.env);
}

/** For a session that runs in a folder above its repos: those known to have no edits since `sinceMs`. */
export function cleanReposBelow(dataDir: string, cwd: string, sinceMs: number): string[] {
    if (!cwd || !path.isAbsolute(cwd)) { return []; }
    let children: string[];
    try { children = fs.readdirSync(cwd).map((name) => path.join(cwd, name)); } catch { return []; }
    const open = workspaceGroups(dataDir).flat().filter((root) => isInside(root, cwd));
    const gitDirs = [...new Set([...children, ...open].map(canonicalPath))].map(resolveDotGit).filter((dir): dir is string => dir !== null);
    return gitDirs.length > MAX_CHILD_REPOS ? [] : gitDirs.filter((gitDir) => !hasEditsSince(gitDir, sinceMs)).map(canonicalPath);
}

// ─── Commit attribution ──────────────────────────────────────────────────────

/** Claude Code or Copilot CLI, when their variables are in the environment. */
function claudeOrCopilot(env: NodeJS.ProcessEnv): CommitAgent | null {
    const claude = getClaudeEnvSessionId(env);
    if (claude) { return { agent: 'claude', sessionId: claude }; }
    if (env.COPILOT_CLI !== '1') { return null; }
    const id = env.COPILOT_AGENT_SESSION_ID;
    return { agent: 'copilot', sessionId: id && SESSION_ID_RE.test(id) ? id : null };
}

/**
 * The agent that is running this process, if any. Hermes passes on the variables of an agent it
 * was started from, so with both present the one whose turn began last is the one at work.
 */
export function envAgent(dataDir: string, env: NodeJS.ProcessEnv = process.env): CommitAgent | null {
    const other = claudeOrCopilot(env);
    const hermes = getHermesEnv(env);
    if (!hermes) { return other; }
    const agent = { agent: 'hermes', sessionId: hermes.sessionId };
    const session = other?.sessionId ? loadAgentSession(dataDir, other.sessionId) : null;
    const turn = session?.turns[session.turns.length - 1];
    if (!session || !turn || turn.end !== null || Date.now() - session.lastEvent > OPEN_TURN_TTL_MS) { return agent; }
    const prompt = hermes.sessionId ? lastHermesPrompt(hermes.home, hermes.sessionId) : null;
    return prompt !== null && turn.start > prompt ? other : agent;
}

/** Root folders open together in one editor window, as recorded by the extension. */
function workspaceGroups(dataDir: string): string[][] {
    try {
        const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'workspace-groups.json'), 'utf8')) as { groups?: Record<string, { roots?: unknown }> };
        return Object.values(raw.groups ?? {}).map((g) => Array.isArray(g.roots) ? g.roots.filter((r): r is string => typeof r === 'string') : []);
    } catch {
        return [];
    }
}

function coversRepo(session: AgentSession, gitDir: string, root: string, groups: string[][]): boolean {
    if (session.gitDir && canonicalPath(commonDirOf(session.gitDir)) === canonicalPath(commonDirOf(gitDir))) { return true; }
    if (!session.cwd || !path.isAbsolute(session.cwd)) { return false; }
    if (isInside(root, session.cwd)) { return true; }
    return groups.some((roots) => roots.some((r) => isInside(session.cwd, r)) && roots.some((r) => isInside(root, r)));
}

/**
 * Sub-agents that may still change the repo, started by this session or another one working there.
 * For the state kept outside any repo: by one that runs outside any.
 */
export function hasRunningSubagents(dataDir: string, gitDir: string, sessionId: string): boolean {
    const root = worktreeOf(gitDir);
    return recentSessions(dataDir).some(({ id, session }) =>
        session.subagents.length > 0 && (id === sessionId || (root ? coversRepo(session, gitDir, root, []) : session.gitDir === null)));
}

/** The agent session this commit belongs to, judged without any pending state. */
export function findCommitAgent(dataDir: string, gitDir: string, cwd: string): CommitAgent | null {
    const fromEnv = envAgent(dataDir);
    if (fromEnv) { return fromEnv; }

    const root = worktreeOf(gitDir) ?? path.resolve(cwd);
    const groups = workspaceGroups(dataDir);
    const candidates = recentSessions(dataDir).filter(({ session }) => session.turns.length > 0 && coversRepo(session, gitDir, root, groups));
    if (candidates.length === 0) { return null; }

    const staged = gitList(root, ['diff', '--cached', '--name-only', '--no-renames', '-z'], process.env) ?? [];
    const modified = mtimes(root, staged);
    const onlyDeletions = staged.length > 0 && modified.length === 0; // nothing left to compare times with
    const now = Date.now();
    for (const { id, session } of candidates) {
        const edited = session.turns.some(({ start, end }) => {
            if (end === null && now - session.lastEvent > OPEN_TURN_TTL_MS) { return false; }
            const until = end ?? now;
            if (onlyDeletions && end === null) { return true; }
            return modified.some((ms) => ms >= start - MTIME_SLACK_MS && ms <= until + MTIME_SLACK_MS);
        });
        if (edited) { return { agent: session.agent || 'copilot', sessionId: id }; }
    }
    return null;
}
