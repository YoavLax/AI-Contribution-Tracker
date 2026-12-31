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
import { withFileLock } from './file-lock';
import { canonicalPath, commonDirOf, isInside, worktreeOf } from './git-dir';
import { writeFileAtomic } from './hook-utils';

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_TURNS = 50;
const SESSION_TTL_MS = 7 * 24 * 3600_000;
/** A turn without a Stop event (cancelled, crashed) stops counting this long after its last event. */
const OPEN_TURN_TTL_MS = 12 * 3600_000;
const MTIME_SLACK_MS = 1000;
const MAX_FILES = 5000;

export interface AgentTurn {
    start: number;
    end: number | null;
}

export interface AgentSession {
    /** Empty when the agent did not identify itself. */
    agent: string;
    cwd: string;
    gitDir: string | null;
    lastEvent: number;
    turns: AgentTurn[];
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
            lastEvent: typeof raw.lastEvent === 'number' ? raw.lastEvent : 0,
            turns: Array.isArray(raw.turns) ? raw.turns.filter((t) => typeof t?.start === 'number') : [],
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
            writeFileAtomic(file, JSON.stringify({
                agent: event.agent || prev?.agent || '',
                cwd: event.cwd || prev?.cwd || '',
                gitDir: event.gitDir ?? prev?.gitDir ?? null,
                lastEvent: now,
                turns: turns.slice(-MAX_TURNS),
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

/** Uncommitted files of the worktree were modified since `sinceMs`. True when that cannot be told. */
export function hasEditsSince(gitDir: string, sinceMs: number): boolean {
    const root = worktreeOf(gitDir);
    if (!root) { return true; }
    // A hook's GIT_DIR / GIT_INDEX_FILE point at the repo being committed, not necessarily this one.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(DIR|INDEX_FILE|WORK_TREE|PREFIX|COMMON_DIR)$/.test(key)));
    const entries = gitList(root, ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames'], env);
    if (!entries) { return true; }
    return mtimes(root, entries.map((entry) => entry.slice(3))).some((ms) => ms >= sinceMs - MTIME_SLACK_MS);
}

// ─── Commit attribution ──────────────────────────────────────────────────────

/** The agent that is running this process, if any. */
export function envAgent(env: NodeJS.ProcessEnv = process.env): CommitAgent | null {
    const claude = getClaudeEnvSessionId(env);
    if (claude) { return { agent: 'claude', sessionId: claude }; }
    if (env.COPILOT_CLI !== '1') { return null; }
    const id = env.COPILOT_AGENT_SESSION_ID;
    return { agent: 'copilot', sessionId: id && SESSION_ID_RE.test(id) ? id : null };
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

/** The agent session this commit belongs to, judged without any pending state. */
export function findCommitAgent(dataDir: string, gitDir: string, cwd: string): CommitAgent | null {
    const fromEnv = envAgent();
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
