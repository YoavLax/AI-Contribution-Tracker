/**
 * Claude Code session attribution.
 *
 * Claude Code's Bash tool exports CLAUDECODE=1 and CLAUDE_CODE_SESSION_ID, so a
 * `git commit` run by Claude (main agent or any sub-agent, in any repo or
 * worktree) carries the session id into the git hook. The session's transcripts
 * are the source of truth for its stats:
 *   <claude config>/projects/<any project>/<sessionId>.jsonl                      main agent
 *   <claude config>/projects/<any project>/<sessionId>/subagents/agent-<id>.jsonl sub-agents
 *   (+ agent-<id>.meta.json with the agent type)
 * Copilot CLI runs launched from inside the session are folded in as a sub-agent.
 *
 * Each session keeps a watermark (`lastConsumedAt`) in <dataDir>/sessions/<id>.json.
 * A commit reads only activity in (lastConsumedAt, now] and then advances it, so
 * every token/prompt is attributed exactly once across all repos and worktrees.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { TokenTotals } from './hook-handler';
import { sanitizeSingleLine, unionStrings, writeFileAtomic } from './hook-utils';
import { withFileLock } from './file-lock';
import { scanJsonlBackward } from './jsonl-reader';

export const CLAUDE_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Path-safe id for foreign (Copilot CLI) sessions used as a directory name. */
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const COPILOT_SUBAGENT_TYPE = 'copilot-cli';
const SYNTHETIC_MODEL = '<synthetic>';
/**
 * Transcripts are read back only to the window start minus this margin: lines of
 * one API message are written within seconds, so any message whose first line
 * precedes the window by more than this cannot have later lines inside it.
 */
const WINDOW_LOOKBACK_MS = 30 * 60 * 1000;

/** User entries that are UI/system plumbing, not a human prompt to the model. */
const NON_PROMPT_PREFIXES = [
    '<local-command-', '<command-name>', '<bash-input>', '<bash-stdout>', '<bash-stderr>',
    '<task-notification>', '<system-reminder>', '[Request interrupted',
];
const NON_HUMAN_TURN_ORIGINS = new Set(['scheduled', 'task_notification', 'peer']);


// ─── Public types ────────────────────────────────────────────────────────────

/** Activity of one agent session (main agent + its sub-agents) inside a time window. */
export interface AgentActivity {
    mainModels: string[];
    promptCount: number;
    subagentTypes: string[];
    subagentModels: string[];
    subagentCount: number;
    tokensByModel: Record<string, TokenTotals>;
}

export interface ClaudeSessionRecord {
    /** ISO timestamp: transcript activity at or before this was already attributed. */
    lastConsumedAt?: string;
    /** Copilot CLI sessions launched from inside this Claude session. */
    copilotSessionIds?: string[];
}

export interface TimeWindow {
    /** Exclusive lower bound (epoch ms); null = from the beginning. */
    afterMs: number | null;
    /** Inclusive upper bound (epoch ms). */
    untilMs: number;
}

// ─── Environment / paths ─────────────────────────────────────────────────────

/** The Claude session that is running this process, if any (validated, never trusted raw). */
export function getClaudeEnvSessionId(env: NodeJS.ProcessEnv = process.env): string | null {
    if (env.CLAUDECODE !== '1') { return null; }
    const sid = env.CLAUDE_CODE_SESSION_ID;
    return typeof sid === 'string' && CLAUDE_SESSION_ID_RE.test(sid) ? sid : null;
}

/** Claude Code config dir (honours Claude Code's own CLAUDE_CONFIG_DIR override). */
export function claudeConfigDir(): string {
    const override = process.env.CLAUDE_CONFIG_DIR;
    return override && override.trim() ? override : path.join(os.homedir(), '.claude');
}

/** Copilot CLI home (~/.copilot); AI_TRACKER_COPILOT_DIR overrides it like the other AI_TRACKER_* paths. */
export function copilotHomeDir(): string {
    const override = process.env.AI_TRACKER_COPILOT_DIR;
    return override && override.trim() ? override : path.join(os.homedir(), '.copilot');
}

function toSlashes(p: string): string {
    return p.replace(/\\/g, '/');
}

/** True for a Claude Code transcript path (as sent in every Claude hook payload). */
export function isClaudeTranscriptPath(transcriptPath: string | undefined): boolean {
    if (!transcriptPath) { return false; }
    const p = toSlashes(transcriptPath);
    const projectsRoot = toSlashes(path.join(claudeConfigDir(), 'projects')) + '/';
    return p.startsWith(projectsRoot) || p.includes('/.claude/projects/');
}

// ─── Activity helpers ────────────────────────────────────────────────────────

export function emptyActivity(): AgentActivity {
    return { mainModels: [], promptCount: 0, subagentTypes: [], subagentModels: [], subagentCount: 0, tokensByModel: {} };
}

export function hasActivity(a: AgentActivity): boolean {
    return a.promptCount > 0 || a.subagentCount > 0 || a.mainModels.length > 0 ||
        a.subagentModels.length > 0 || Object.keys(a.tokensByModel).length > 0;
}

export function mergeTokens(a: Record<string, TokenTotals>, b: Record<string, TokenTotals>): Record<string, TokenTotals> {
    const out: Record<string, TokenTotals> = { ...a };
    for (const [model, t] of Object.entries(b)) {
        const prev = out[model];
        out[model] = prev
            ? {
                inputTokens: prev.inputTokens + t.inputTokens,
                outputTokens: prev.outputTokens + t.outputTokens,
                cachedTokens: prev.cachedTokens + t.cachedTokens,
                reasoningTokens: prev.reasoningTokens + t.reasoningTokens,
            }
            : { ...t };
    }
    return out;
}

export function mergeActivity(a: AgentActivity, b: AgentActivity): AgentActivity {
    return {
        mainModels: unionStrings(a.mainModels, b.mainModels),
        promptCount: a.promptCount + b.promptCount,
        subagentTypes: unionStrings(a.subagentTypes, b.subagentTypes),
        subagentModels: unionStrings(a.subagentModels, b.subagentModels),
        subagentCount: a.subagentCount + b.subagentCount,
        tokensByModel: mergeTokens(a.tokensByModel, b.tokensByModel),
    };
}

function inWindow(ms: number, w: TimeWindow): boolean {
    return !isNaN(ms) && (w.afterMs === null || ms > w.afterMs) && ms <= w.untilMs;
}

function timestampMs(entry: Record<string, unknown>): number {
    return typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
}

function num(v: unknown): number {
    return typeof v === 'number' && isFinite(v) && v > 0 ? v : 0;
}

// ─── Claude transcripts ──────────────────────────────────────────────────────

interface SessionFiles {
    main: string[];
    subagents: Array<{ transcript: string; meta: string }>;
}

/** Every transcript of the session, across all project dirs (cwd != committed repo). */
function findSessionFiles(sessionId: string): SessionFiles {
    const files: SessionFiles = { main: [], subagents: [] };
    const projectsDir = path.join(claudeConfigDir(), 'projects');
    let projects: string[];
    try { projects = fs.readdirSync(projectsDir); } catch { return files; }
    for (const project of projects.sort()) {
        const main = path.join(projectsDir, project, `${sessionId}.jsonl`);
        if (fs.existsSync(main)) { files.main.push(main); }
        const subDir = path.join(projectsDir, project, sessionId, 'subagents');
        let names: string[];
        try { names = fs.readdirSync(subDir); } catch { continue; }
        for (const name of names.sort()) {
            if (!/^agent-.+\.jsonl$/.test(name)) { continue; }
            const stem = name.slice(0, -'.jsonl'.length);
            files.subagents.push({ transcript: path.join(subDir, name), meta: path.join(subDir, `${stem}.meta.json`) });
        }
    }
    return files;
}

interface AssistantMessage {
    firstMs: number;
    model: string;
    sidechain: boolean;
    usage: Record<string, unknown> | null;
}

/**
 * Group assistant lines by API message id. Claude writes one line per content
 * block, each repeating the same usage; a message is attributed once, to the
 * window containing its FIRST line (so a message straddling a commit is never
 * counted twice). `ordinal` keys lines without a message id.
 */
function addAssistantMessage(entry: Record<string, unknown>, ordinal: number, into: Map<string, AssistantMessage>): void {
    if (entry.type !== 'assistant') { return; }
    const msg = entry.message as Record<string, unknown> | undefined;
    const model = sanitizeSingleLine(msg?.model);
    if (!msg || !model || model === SYNTHETIC_MODEL) { return; }
    const ms = timestampMs(entry);
    const key = typeof msg.id === 'string' && msg.id ? msg.id : `${String(entry.uuid ?? '')}#${ordinal}#${ms}`;
    const prev = into.get(key);
    if (prev && !(ms < prev.firstMs)) { return; }
    const usage = msg.usage && typeof msg.usage === 'object' ? msg.usage as Record<string, unknown> : null;
    into.set(key, { firstMs: ms, model, sidechain: entry.isSidechain === true, usage });
}

/** Claude usage -> totals: in = fresh + cache creation + cache read; cached = cache read (subset of in). */
export function claudeUsageToTotals(usage: Record<string, unknown>): TokenTotals {
    const cached = num(usage.cache_read_input_tokens);
    return {
        inputTokens: num(usage.input_tokens) + num(usage.cache_creation_input_tokens) + cached,
        outputTokens: num(usage.output_tokens),
        cachedTokens: cached,
        reasoningTokens: 0,
    };
}

function addTotals(acc: Record<string, TokenTotals>, model: string, t: TokenTotals): Record<string, TokenTotals> {
    if (t.inputTokens === 0 && t.outputTokens === 0) { return acc; }
    return mergeTokens(acc, { [model]: t });
}

function textOf(content: unknown): { text: string; hasImage: boolean; hasToolResult: boolean } {
    if (typeof content === 'string') { return { text: content, hasImage: false, hasToolResult: false }; }
    if (!Array.isArray(content)) { return { text: '', hasImage: false, hasToolResult: false }; }
    const blocks = content.filter((b): b is Record<string, unknown> => !!b && typeof b === 'object');
    return {
        text: blocks.filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text as string).join('\n'),
        hasImage: blocks.some((b) => b.type === 'image'),
        hasToolResult: blocks.some((b) => b.type === 'tool_result'),
    };
}

/** A main-transcript user entry typed by a human (incl. slash commands), not tool/system plumbing. */
export function isHumanPrompt(entry: Record<string, unknown>): boolean {
    if (entry.type !== 'user' || entry.isMeta === true || entry.isSidechain === true ||
        entry.isCompactSummary === true || entry.isVisibleInTranscriptOnly === true ||
        entry.toolUseResult !== undefined || entry.promptSource === 'system') {
        return false;
    }
    if (typeof entry.turnOrigin === 'string' && NON_HUMAN_TURN_ORIGINS.has(entry.turnOrigin)) { return false; }
    const { text, hasImage, hasToolResult } = textOf((entry.message as Record<string, unknown> | undefined)?.content);
    if (hasToolResult) { return false; }
    const trimmed = text.trim();
    if (!trimmed) { return hasImage; }
    return !NON_PROMPT_PREFIXES.some((p) => trimmed.startsWith(p));
}

function subagentType(metaFile: string): string {
    try {
        const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as Record<string, unknown>;
        return sanitizeSingleLine(meta.agentType);
    } catch {
        return '';
    }
}

const TRANSCRIPT_TYPE_HINTS = ['"type":"user"', '"type":"assistant"', '"type": "user"', '"type": "assistant"'];

/** Prompts, models and tokens of a Claude session (main + sub-agents) inside the window. */
export function collectClaudeActivity(sessionId: string, window: TimeWindow): AgentActivity {
    if (!CLAUDE_SESSION_ID_RE.test(sessionId)) { return emptyActivity(); }
    const files = findSessionFiles(sessionId);
    const mainMessages = new Map<string, AssistantMessage>();
    const subMessages = new Map<string, AssistantMessage>();
    const promptIds = new Set<string>();
    // Transcripts are read newest-first and only back to the window start (minus a
    // look-back so the earlier lines of a message straddling the start are seen).
    const stopBeforeMs = window.afterMs === null ? null : window.afterMs - WINDOW_LOOKBACK_MS;
    let ordinal = 0;

    for (const file of files.main) {
        scanJsonlBackward(file, TRANSCRIPT_TYPE_HINTS, stopBeforeMs, (e) => {
            const n = ordinal++;
            addAssistantMessage(e, n, mainMessages);
            if (isHumanPrompt(e) && inWindow(timestampMs(e), window)) { promptIds.add(String(e.uuid ?? `${file}#${n}`)); }
        });
    }

    let activity: AgentActivity = { ...emptyActivity(), promptCount: promptIds.size };
    for (const sub of files.subagents) {
        let active = false;
        scanJsonlBackward(sub.transcript, TRANSCRIPT_TYPE_HINTS, stopBeforeMs, (e) => {
            addAssistantMessage(e, ordinal++, subMessages);
            if ((e.type === 'user' || e.type === 'assistant') && inWindow(timestampMs(e), window)) { active = true; }
        });
        if (!active) { continue; }
        const type = subagentType(sub.meta);
        activity = {
            ...activity,
            subagentCount: activity.subagentCount + 1,
            subagentTypes: type ? unionStrings(activity.subagentTypes, [type]) : activity.subagentTypes,
        };
    }

    // Chronological, so models/tokens are listed in order of first use whatever the read direction.
    const billable = [
        ...[...mainMessages.values()].map((m) => ({ m, isSub: m.sidechain })),
        ...[...subMessages].filter(([key]) => !mainMessages.has(key)).map(([, m]) => ({ m, isSub: true })),
    ].sort((a, b) => (a.m.firstMs || 0) - (b.m.firstMs || 0));
    for (const { m, isSub } of billable) {
        if (!inWindow(m.firstMs, window)) { continue; }
        activity = {
            ...activity,
            mainModels: isSub ? activity.mainModels : unionStrings(activity.mainModels, [m.model]),
            subagentModels: isSub ? unionStrings(activity.subagentModels, [m.model]) : activity.subagentModels,
            tokensByModel: m.usage ? addTotals(activity.tokensByModel, m.model, claudeUsageToTotals(m.usage)) : activity.tokensByModel,
        };
    }
    return activity;
}

// ─── Nested Copilot CLI sessions ─────────────────────────────────────────────

const COPILOT_TYPE_HINTS = ['"type":"'];

function copilotUsageToTotals(u: Record<string, unknown>): TokenTotals {
    return {
        inputTokens: num(u.inputTokens),
        outputTokens: num(u.outputTokens),
        cachedTokens: num(u.cacheReadTokens),
        reasoningTokens: num(u.reasoningTokens),
    };
}

/**
 * A Copilot CLI session (launched from inside the Claude session) as a sub-agent.
 * Tokens come from per-call `session.usage_record` events in the window; older
 * CLIs without them fall back to `session.shutdown` totals when shutdown is in the window.
 */
function collectCopilotActivity(copilotSessionId: string, window: TimeWindow): { activity: AgentActivity; finished: boolean } {
    const none = { activity: emptyActivity(), finished: false };
    if (!SAFE_SESSION_ID_RE.test(copilotSessionId)) { return none; }
    const file = path.join(copilotHomeDir(), 'session-state', copilotSessionId, 'events.jsonl');

    // One streaming pass (newest first, bounded memory). Whether the CLI writes
    // per-call usage records is only known at the end, so the shutdown-totals
    // fallback is accumulated separately and chosen afterwards.
    let seen = false;
    let hasUsageRecords = false;
    let active = false;
    let finished = false;
    let models: string[] = [];
    let usageTokens: Record<string, TokenTotals> = {};
    let shutdownModels: string[] = [];
    let shutdownTokens: Record<string, TokenTotals> = {};
    scanJsonlBackward(file, COPILOT_TYPE_HINTS, null, (e) => {
        seen = true;
        const ms = timestampMs(e);
        const data = (e.data && typeof e.data === 'object' ? e.data : {}) as Record<string, unknown>;
        if (e.type === 'session.usage_record') { hasUsageRecords = true; }
        if (e.type === 'session.shutdown' && !isNaN(ms) && ms <= window.untilMs) { finished = true; }
        if (!inWindow(ms, window)) { return; }
        if (e.type === 'user.message' || e.type === 'assistant.message' || e.type === 'session.usage_record') { active = true; }
        const model = sanitizeSingleLine(e.type === 'session.model_change' ? data.newModel : data.model);
        if (model && (e.type === 'assistant.message' || e.type === 'session.model_change')) { models = unionStrings(models, [model]); }
        if (e.type === 'session.usage_record' && data.usage && typeof data.usage === 'object') {
            const usage = data.usage as Record<string, unknown>;
            const usageModel = sanitizeSingleLine(usage.model) || 'unknown';
            models = unionStrings(models, [usageModel]);
            usageTokens = addTotals(usageTokens, usageModel, copilotUsageToTotals(usage));
        }
        if (e.type === 'session.shutdown' && data.modelMetrics && typeof data.modelMetrics === 'object') {
            for (const [m, metrics] of Object.entries(data.modelMetrics as Record<string, { usage?: Record<string, unknown> }>)) {
                const label = sanitizeSingleLine(m);
                if (!label || !metrics?.usage) { continue; }
                shutdownModels = unionStrings(shutdownModels, [label]);
                shutdownTokens = addTotals(shutdownTokens, label, copilotUsageToTotals(metrics.usage));
            }
        }
    });
    if (!seen) { return none; }
    const tokens = hasUsageRecords ? usageTokens : shutdownTokens;
    const allModels = hasUsageRecords ? models : unionStrings(models, shutdownModels);
    if (!active && Object.keys(tokens).length === 0) { return { activity: emptyActivity(), finished }; }
    return {
        activity: {
            ...emptyActivity(),
            subagentTypes: [COPILOT_SUBAGENT_TYPE],
            subagentModels: [...allModels].reverse(), // read newest-first; list in order of use
            // Intentional: a Copilot CLI run nested in a Claude session counts as ONE
            // sub-agent invocation however many prompts it was given — for the Claude
            // session it is one delegated task, like a Task-tool sub-agent. Its prompts
            // are not added to the session's human prompt count.
            subagentCount: 1,
            tokensByModel: tokens,
        },
        finished,
    };
}

// ─── Session record (watermark) ──────────────────────────────────────────────

function sessionsDir(dataDir: string): string {
    return path.join(dataDir, 'sessions');
}

function sessionRecordPath(dataDir: string, sessionId: string): string {
    return path.join(sessionsDir(dataDir), `${sessionId}.json`);
}

export function loadSessionRecord(dataDir: string, sessionId: string): ClaudeSessionRecord {
    if (!CLAUDE_SESSION_ID_RE.test(sessionId)) { return {}; }
    try {
        const raw = JSON.parse(fs.readFileSync(sessionRecordPath(dataDir, sessionId), 'utf8')) as Record<string, unknown>;
        const record: ClaudeSessionRecord = {};
        if (typeof raw.lastConsumedAt === 'string' && !isNaN(Date.parse(raw.lastConsumedAt))) {
            record.lastConsumedAt = raw.lastConsumedAt;
        }
        if (Array.isArray(raw.copilotSessionIds)) {
            record.copilotSessionIds = raw.copilotSessionIds.filter((id): id is string => typeof id === 'string' && SAFE_SESSION_ID_RE.test(id));
        }
        return record;
    } catch {
        return {};
    }
}

/** Atomic write (tmp + rename) so concurrent readers never see a partial file. */
function saveSessionRecord(dataDir: string, sessionId: string, record: ClaudeSessionRecord): void {
    const file = sessionRecordPath(dataDir, sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(file, JSON.stringify(record));
}

/**
 * Serialize read-modify-write of one session record (parallel sub-agents commit
 * concurrently). Never blocks a commit for long: proceeds unlocked after a timeout.
 */
function withSessionLock<T>(dataDir: string, sessionId: string, fn: () => T): T {
    fs.mkdirSync(sessionsDir(dataDir), { recursive: true });
    return withFileLock(`${sessionRecordPath(dataDir, sessionId)}.lock`, fn);
}

/** Remember a Copilot CLI session launched from inside a Claude session (folded in at commit time). */
export function recordNestedCopilotSession(dataDir: string, claudeSessionId: string, copilotSessionId: string): void {
    if (!CLAUDE_SESSION_ID_RE.test(claudeSessionId) || !SAFE_SESSION_ID_RE.test(copilotSessionId)) { return; }
    withSessionLock(dataDir, claudeSessionId, () => {
        const record = loadSessionRecord(dataDir, claudeSessionId);
        const ids = record.copilotSessionIds ?? [];
        if (ids.includes(copilotSessionId)) { return; }
        saveSessionRecord(dataDir, claudeSessionId, { ...record, copilotSessionIds: [...ids, copilotSessionId] });
    });
}

/**
 * Attribute everything the session did since its watermark (main transcript,
 * sub-agents, nested Copilot CLI runs) and advance the watermark to `nowMs`.
 */
export function consumeClaudeSession(dataDir: string, sessionId: string, nowMs: number): AgentActivity {
    if (!CLAUDE_SESSION_ID_RE.test(sessionId)) { return emptyActivity(); }
    return withSessionLock(dataDir, sessionId, () => {
        const record = loadSessionRecord(dataDir, sessionId);
        const after = record.lastConsumedAt ? Date.parse(record.lastConsumedAt) : NaN;
        const window: TimeWindow = { afterMs: isNaN(after) ? null : after, untilMs: nowMs };

        let activity = collectClaudeActivity(sessionId, window);
        const stillRunning: string[] = [];
        for (const copilotId of record.copilotSessionIds ?? []) {
            const nested = collectCopilotActivity(copilotId, window);
            activity = mergeActivity(activity, nested.activity);
            if (!nested.finished) { stillRunning.push(copilotId); }
        }
        saveSessionRecord(dataDir, sessionId, {
            lastConsumedAt: new Date(nowMs).toISOString(),
            ...(stillRunning.length > 0 ? { copilotSessionIds: stillRunning } : {}),
        });
        return activity;
    });
}
