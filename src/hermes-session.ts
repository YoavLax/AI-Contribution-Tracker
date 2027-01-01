/**
 * Hermes Agent session attribution.
 *
 * Hermes runs every command with HERMES_AGENT=true and HERMES_SESSION_ID, so a `git commit`
 * it makes identifies itself. Prompts, models, sub-agents and tokens are read from Hermes's own
 * database, <hermes home>/state.db. Message text is never read.
 *
 * Its token counters are running totals per session. What earlier commits already reported is
 * kept in <dataDir>/hermes-sessions/<id>.json, so everything is attributed exactly once.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentActivity, emptyActivity, mergeTokens } from './claude-session';
import { withFileLock } from './file-lock';
import { sanitizeSingleLine, unionStrings, writeFileAtomic } from './hook-utils';
import { openReadOnlyDb, ReadOnlyDb } from './sqlite';

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_PARENTS = 50;

/** Hermes hook events that are tracked, and what they mean here. */
export const HERMES_EVENTS: Readonly<Record<string, string | undefined>> = {
    pre_llm_call: 'UserPromptSubmit',
    subagent_start: 'SubagentStart',
    subagent_stop: 'SubagentStop',
    on_session_end: 'Stop', // sent at the end of every turn
};

export function defaultHermesHome(env: NodeJS.ProcessEnv = process.env): string {
    return process.platform === 'win32'
        ? path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'hermes')
        : path.join(os.homedir(), '.hermes');
}

/** Data folder of the Hermes profile this process runs under. */
export function hermesHome(env: NodeJS.ProcessEnv = process.env): string {
    return env.HERMES_HOME?.trim() || defaultHermesHome(env);
}

/** The Hermes session running this process, if any. */
export function getHermesEnv(env: NodeJS.ProcessEnv = process.env): { home: string; sessionId: string | null } | null {
    if (env.HERMES_AGENT !== 'true' && env.HERMES_AGENT !== '1' && env.AI_AGENT !== 'hermes-agent') { return null; }
    const home = hermesHome(env);
    return { home, sessionId: hermesRootSession(home, env.HERMES_SESSION_ID ?? '') };
}

// ─── Hermes's database ───────────────────────────────────────────────────────

/** Run `read` on the database; null when it is missing, locked, or this runtime has no SQLite. */
function withDb<T>(home: string, read: (db: ReadOnlyDb) => T): T | null {
    const file = path.join(home, 'state.db');
    const db = fs.existsSync(file) ? openReadOnlyDb(file) : null;
    if (!db) { return null; }
    try { return read(db); } catch { return null; } finally { db.close(); }
}

/** The session a user talks to: sub-agents and continuations after a compaction have an id of their own. */
export function hermesRootSession(home: string, sessionId: string): string | null {
    if (!SESSION_ID_RE.test(sessionId)) { return null; }
    const root = withDb(home, (db) => {
        let id = sessionId;
        for (let i = 0; i < MAX_PARENTS; i++) {
            const [parent] = db.all(
                `SELECT p.id AS id FROM sessions s JOIN sessions p ON p.id = s.parent_session_id
                 WHERE s.id = ? AND (s.source = 'subagent' OR p.end_reason = 'compression')`, [id]);
            if (typeof parent?.id !== 'string') { break; }
            id = parent.id;
        }
        return id;
    });
    return root && SESSION_ID_RE.test(root) ? root : sessionId;
}

/** The session with its continuations and sub-agents; `sub` is 1 for the latter. */
const FAMILY = `WITH RECURSIVE family(id, sub) AS (
    SELECT id, 0 FROM sessions WHERE id = ?
    UNION
    SELECT s.id, f.sub OR s.source = 'subagent' FROM family f
    JOIN sessions p ON p.id = f.id JOIN sessions s ON s.parent_session_id = f.id
    WHERE s.source = 'subagent' OR p.end_reason = 'compression')`;

function columnsOf(db: ReadOnlyDb, table: string): Set<unknown> {
    return new Set(db.all(`SELECT name FROM pragma_table_info('${table}')`, []).map((row) => row.name));
}

/** SQL condition for messages a person wrote, leaving out the notes Hermes itself adds as user messages. */
function promptCondition(db: ReadOnlyDb): string {
    const columns = columnsOf(db, 'messages');
    return ["m.role = 'user'", 'f.sub = 0',
        ...columns.has('display_kind') ? ["COALESCE(m.display_kind, '') = ''"] : [],
        ...columns.has('_compressed_summary') ? ['m._compressed_summary = 0'] : [],
        ...columns.has('observed') ? ['COALESCE(m.observed, 0) = 0'] : [],
    ].join(' AND ');
}

/** When the session got its latest prompt (epoch ms), or null when unknown. */
export function lastHermesPrompt(home: string, sessionId: string): number | null {
    const seconds = withDb(home, (db) => db.all(
        `${FAMILY} SELECT MAX(m.timestamp) AS at FROM messages m JOIN family f ON f.id = m.session_id WHERE ${promptCondition(db)}`, [sessionId])[0]?.at);
    return typeof seconds === 'number' ? seconds * 1000 : null;
}

interface Usage {
    key: string;
    model: string;
    sub: boolean;
    /** Side work of Hermes itself, such as naming the session: its tokens count, its model wrote nothing. */
    side: boolean;
    counts: number[];
}

function readUsage(db: ReadOnlyDb, sessionId: string): Usage[] {
    const sums = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens'];
    // Hermes versions before the per-model table only have totals per session.
    const perModel = columnsOf(db, 'session_model_usage').size > 0;
    const rows = perModel
        ? db.all(`${FAMILY} SELECT u.session_id AS id, u.model AS model, u.task AS task, f.sub AS sub, ${sums.map((c) => `SUM(u.${c}) AS ${c}`).join(', ')}
            FROM session_model_usage u JOIN family f ON f.id = u.session_id
            GROUP BY u.session_id, u.model, u.task ORDER BY f.sub, MIN(u.first_seen)`, [sessionId])
        : db.all(`${FAMILY} SELECT s.id AS id, s.model AS model, '' AS task, f.sub AS sub, ${sums.map((c) => `s.${c} AS ${c}`).join(', ')}
            FROM sessions s JOIN family f ON f.id = s.id ORDER BY f.sub, s.started_at`, [sessionId]);
    return rows.map((row) => ({
        key: [row.id, row.model, row.task].join('|'),
        model: sanitizeSingleLine(row.model),
        sub: Number(row.sub) === 1,
        side: !!row.task,
        counts: sums.map((column) => Number(row[column]) || 0),
    }));
}

// ─── What earlier commits already reported ───────────────────────────────────

interface HermesRecord {
    home?: string;
    /** Epoch ms: messages up to here were already attributed. */
    lastConsumedAt?: number;
    /** Token totals already attributed, per session, model and task. */
    reported?: Record<string, number[]>;
}

function recordPath(dataDir: string, sessionId: string): string {
    return path.join(dataDir, 'hermes-sessions', `${sessionId}.json`);
}

function updateRecord<T>(dataDir: string, sessionId: string, update: (record: HermesRecord) => { record: HermesRecord | null; result: T }): T {
    const file = recordPath(dataDir, sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return withFileLock(`${file}.lock`, () => {
        let current: HermesRecord = {};
        try { current = JSON.parse(fs.readFileSync(file, 'utf8')) as HermesRecord; } catch { /* first use */ }
        const { record, result } = update(current);
        if (record) { writeFileAtomic(file, JSON.stringify(record)); }
        return result;
    });
}

/** A commit made by a person does not say which Hermes profile the session belongs to. */
export function rememberHermesHome(dataDir: string, sessionId: string, home: string): void {
    updateRecord(dataDir, sessionId, (record) => ({ record: record.home === home ? null : { ...record, home }, result: undefined }));
}

/**
 * Everything the session did since its last commit, which is then marked as reported.
 * Null when that cannot be read.
 */
export function collectHermesActivity(dataDir: string, sessionId: string, nowMs: number): AgentActivity | null {
    if (!SESSION_ID_RE.test(sessionId)) { return null; }
    try {
        return updateRecord<AgentActivity | null>(dataDir, sessionId, (record) => {
            const home = record.home && fs.existsSync(path.join(record.home, 'state.db')) ? record.home : hermesHome();
            const read = withDb(home, (db) => {
                const since = [sessionId, (record.lastConsumedAt ?? 0) / 1000, nowMs / 1000];
                const inWindow = 'm.timestamp > ? AND m.timestamp <= ?';
                const count = (what: string, condition: string): number => Number(db.all(
                    `${FAMILY} SELECT COUNT(DISTINCT ${what}) AS n FROM messages m JOIN family f ON f.id = m.session_id WHERE ${condition} AND ${inWindow}`, since)[0]?.n) || 0;
                return {
                    prompts: count('m.timestamp', promptCondition(db)), // a continuation repeats messages
                    subagents: count('m.session_id', 'f.sub = 1'),
                    usage: readUsage(db, sessionId),
                };
            });
            if (!read) { return { record: null, result: null }; }

            const activity = { ...emptyActivity(), promptCount: read.prompts, subagentCount: read.subagents };
            const reported = { ...record.reported };
            for (const { key, model, sub, side, counts } of read.usage) {
                const [input, output, cached, cacheWrites, reasoning] = counts.map((n, i) => Math.max(0, n - (reported[key]?.[i] ?? 0)));
                reported[key] = counts;
                if (!model || input + output + cached + cacheWrites === 0) { continue; }
                if (!side && sub) { activity.subagentModels = unionStrings(activity.subagentModels, [model]); }
                if (!side && !sub) { activity.mainModels = unionStrings(activity.mainModels, [model]); }
                activity.tokensByModel = mergeTokens(activity.tokensByModel, {
                    [model]: { inputTokens: input + cached + cacheWrites, outputTokens: output, cachedTokens: cached, reasoningTokens: reasoning },
                });
            }
            return { record: { home, lastConsumedAt: nowMs, reported }, result: activity };
        });
    } catch {
        return null;
    }
}
