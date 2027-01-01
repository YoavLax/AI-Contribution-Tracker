/**
 * Writes the AI marker into the commit message file, on behalf of the git hooks.
 *
 *  prepare-commit-msg  stamps every commit whose message is already known. Unlike
 *                      commit-msg, `git commit --no-verify` does not skip it.
 *  shield              hides the marker while the repo's own commit-msg hook runs, so
 *                      linters (line length, footer rules) judge only the author's text.
 *  commit-msg          puts the marker back, and stamps messages written in an editor:
 *                      stamping those earlier would turn an abandoned commit into a real one.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { CommitAgent } from './agent-sessions';
import { extractMarkers, findMarker, insertMarker, MessageOptions, messageContent } from './commit-message';
import { writeFileAtomic } from './hook-utils';

const JOURNAL_FILENAME = 'AI_IMPACT_STAMPED.json';
const SHIELD_FILENAME = 'AI_IMPACT_SHIELDED.json';

export type GitHookEvent = 'prepare-commit-msg' | 'shield-commit-msg' | 'commit-msg';
export const GIT_HOOK_EVENTS: readonly GitHookEvent[] = ['prepare-commit-msg', 'shield-commit-msg', 'commit-msg'];

export interface Stamp<State> {
    marker: string;
    coAuthors: string[];
    /** The activity behind the marker, so a retried commit can add to it. */
    state: State;
}

interface Journal<State> {
    /** Position of HEAD when the message was stamped: unchanged means the commit did not happen. */
    head: string;
    reflogSize?: number;
    stamp?: Stamp<State>;
    /** Unedited template text; git aborts the commit if the author leaves it as is. */
    template?: string;
}

function git(args: string[], cwd: string): string {
    try {
        return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
        return '';
    }
}

function reflogSize(gitDir: string): number {
    try { return fs.statSync(path.join(gitDir, 'logs', 'HEAD')).size; } catch { return -1; } // no commits yet, or reflogs disabled
}

/** Changes whenever HEAD moves in any way (the reflog grows), including commit + reset. */
function headPosition(gitDir: string, cwd: string): string {
    return [git(['symbolic-ref', '-q', 'HEAD'], cwd), git(['rev-parse', '-q', '--verify', 'HEAD'], cwd), reflogSize(gitDir)].join('|');
}

/** Whether a commit with this marker was made since the reflog had `since` bytes. True when that cannot be told. */
function hasLanded(gitDir: string, cwd: string, marker: string, since: number | undefined): boolean {
    if (since === undefined || since < 0 || reflogSize(gitDir) < since) { return true; }
    try {
        return fs.readFileSync(path.join(gitDir, 'logs', 'HEAD')).subarray(since).toString('utf8').split('\n').some((line) => {
            const sha = line.match(/^[0-9a-f]+ ([0-9a-f]+) .*\tcommit\b/)?.[1];
            return !!sha && findMarker(git(['log', '-1', '--format=%B', sha], cwd)) === marker;
        });
    } catch {
        return true;
    }
}

function readJournal<State>(gitDir: string): Journal<State> | null {
    try { return JSON.parse(fs.readFileSync(path.join(gitDir, JOURNAL_FILENAME), 'utf8')) as Journal<State>; } catch { return null; }
}

/** The journal of an attempt that has not become a commit yet. */
function loadJournal<State>(gitDir: string, cwd: string, head: string): Journal<State> | null {
    const journal = readJournal<State>(gitDir);
    if (!journal || journal.head === head) { return journal; }
    try {
        // HEAD also moves without the commit, e.g. switching branches after a hook rejected it.
        if (journal.stamp && !hasLanded(gitDir, cwd, journal.stamp.marker, journal.reflogSize)) { return { head, stamp: journal.stamp }; }
        fs.unlinkSync(path.join(gitDir, JOURNAL_FILENAME));
    } catch { /* already gone */ }
    return null;
}

interface Amend { marker: string; addsChanges: boolean }

/** The amended commit's marker, when this commit amends one that has it. */
function markedAmend(cwd: string, source: string | undefined): Amend | null {
    if (source !== 'message' && source !== 'commit') { return null; }
    // git exports the author to hooks; only an amend reuses the date of HEAD.
    const date = process.env.GIT_AUTHOR_DATE?.replace(/^@/, '');
    if (!date || git(['log', '-1', '--format=%ad', '--date=raw'], cwd) !== date) { return null; }
    const addsChanges = git(['diff', '--cached', '--name-only', 'HEAD'], cwd) !== '';
    // Dates have whole seconds: a new message right after HEAD was made may just as well be a new commit.
    if (source === 'message' && addsChanges && Date.now() / 1000 - parseInt(date, 10) < 5) { return null; }
    const marker = findMarker(git(['log', '-1', '--format=%B'], cwd));
    return marker ? { marker, addsChanges } : null;
}

function exists(gitDir: string, names: string[]): boolean {
    return names.some((name) => fs.existsSync(path.join(gitDir, name)));
}

/** Replays re-commit existing work and keep its message. */
export function isReplay(gitDir: string): boolean {
    return exists(gitDir, ['rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD']);
}

/** Merges and reverts are generated by git: pending work belongs to the next real commit. */
export function isGenerated(gitDir: string, source?: string, content = ''): boolean {
    // REVERT_HEAD only exists for reverts that stopped, so a clean one is known by its message.
    return source === 'merge' || exists(gitDir, ['MERGE_HEAD', 'REVERT_HEAD']) ||
        (/^(Revert|Reapply) "/.test(content) && /^This reverts commit [0-9a-f]{7,64}\b/m.test(content));
}

/**
 * `git rebase --autosquash` keeps only the first message of a fixup group. Returns the
 * marker of the commits being melded, so folding AI work into a human commit keeps it.
 */
function meldedMarker(gitDir: string, cwd: string): string | null {
    let done: string[];
    try {
        done = fs.readFileSync(path.join(gitDir, 'rebase-merge', 'done'), 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#'));
    } catch {
        return null;
    }
    const markers: string[] = [];
    let melding = false;
    for (const line of done.reverse()) {
        const [command, ...args] = line.trim().split(/\s+/);
        const isMeld = /^(fixup|f|squash|s)$/.test(command);
        if (!melding && !isMeld) { return null; }
        melding = true;
        const sha = args.find((arg) => /^[0-9a-f]{7,64}$/.test(arg));
        const marker = sha ? findMarker(git(['log', '-1', '--format=%B', sha], cwd)) : null;
        if (marker) { markers.push(marker); }
        if (!isMeld) { break; }
    }
    return markers.sort((a, b) => b.length - a.length)[0] ?? null;
}

interface Shield { original: string; text: string; markers: string[] }

/** Read and remove the markers hidden from the repo's own hook (left behind when that hook failed). */
function takeShield(file: string): Shield | null {
    try {
        const shield = JSON.parse(fs.readFileSync(file, 'utf8')) as Shield;
        fs.unlinkSync(file);
        return shield;
    } catch {
        return null;
    }
}

/**
 * Handle one git hook call. `collect` gathers the activity for this commit (adding to
 * that of an earlier attempt), `agent` names the one running this commit, `consume` clears it once the message carries the marker.
 */
export function runGitHook<State>(
    event: GitHookEvent,
    call: { gitDir: string; msgFile: string; source?: string; cwd: string },
    tracker: { agent: () => CommitAgent | null; collect: (previous: Stamp<State> | undefined) => Stamp<State> | null; consume: () => void },
): void {
    const { gitDir, cwd, source } = call;
    const msgFile = path.resolve(cwd, call.msgFile);
    const text = fs.readFileSync(msgFile, 'utf8');
    const editor = process.env.GIT_EDITOR !== ':'; // git sets this for hooks when no editor is used
    const commentChar = editor ? git(['config', '--get', 'core.commentChar'], cwd) : '';
    const options: MessageOptions = { editor, commentChar: commentChar === 'auto' ? '#' : commentChar || '#' };
    const journalFile = path.join(gitDir, JOURNAL_FILENAME);
    const write = (stamp: Stamp<unknown>): void => {
        fs.writeFileSync(msgFile, insertMarker(text, stamp.marker, stamp.coAuthors, options));
    };

    const shieldFile = path.join(gitDir, SHIELD_FILENAME);
    if (event === 'shield-commit-msg') {
        const shielded = extractMarkers(text, options);
        if (shielded.markers.length > 0) {
            writeFileAtomic(shieldFile, JSON.stringify({ original: text, ...shielded }));
            fs.writeFileSync(msgFile, shielded.text);
        }
        return;
    }
    const shielded = takeShield(shieldFile);
    if (event === 'commit-msg' && shielded && !findMarker(text, options)) {
        // The hook may have edited the message; otherwise restore it byte for byte.
        fs.writeFileSync(msgFile, text === shielded.text ? shielded.original : insertMarker(text, shielded.markers.join('\n'), [], options));
        return;
    }

    if (isReplay(gitDir)) {
        const marker = event === 'prepare-commit-msg' && !findMarker(text, options) ? meldedMarker(gitDir, cwd) : null;
        if (marker) { write({ marker, coAuthors: [], state: null }); }
        return;
    }
    const amend = event === 'prepare-commit-msg' ? markedAmend(cwd, source) : null;
    if (amend) {
        const position = headPosition(gitDir, cwd);
        const last = readJournal<State>(gitDir);
        const known = last?.stamp && (last.head === position || last.stamp.marker === amend.marker) ? last.stamp : undefined;
        // Work amended into the commit is used up here; a new message alone leaves it for the next commit.
        const added = amend.addsChanges ? tracker.collect(known) : null;
        const stamp = added && known ? added : { marker: amend.marker, coAuthors: added?.coAuthors ?? [] };
        if (added && known) { writeFileAtomic(path.join(gitDir, JOURNAL_FILENAME), JSON.stringify({ head: position, reflogSize: reflogSize(gitDir), stamp: added })); }
        fs.writeFileSync(msgFile, insertMarker(extractMarkers(text, options).text, stamp.marker, stamp.coAuthors, options));
        if (added) { tracker.consume(); }
        return;
    }
    if (findMarker(text, options)) { return; }

    const content = messageContent(text, options);
    if (isGenerated(gitDir, source, content)) {
        const agent = tracker.agent();
        if (agent) { write({ marker: `Impacted by AI (Agent mode: ${agent.agent})`, coAuthors: [], state: null }); }
        return;
    }

    const head = headPosition(gitDir, cwd);
    const journal = loadJournal<State>(gitDir, cwd, head);
    if (event === 'prepare-commit-msg') {
        if (editor && source === 'template') {
            writeFileAtomic(journalFile, JSON.stringify({ ...journal, head, reflogSize: reflogSize(gitDir), template: content }));
            return;
        }
        if (!content) { return; }
    } else {
        if (!content || content === journal?.template) { return; }
    }

    const stamp = tracker.collect(journal?.stamp);
    if (!stamp) { return; }
    // Journal first: if anything below fails, the next attempt still finds the activity.
    writeFileAtomic(journalFile, JSON.stringify({ head, reflogSize: reflogSize(gitDir), stamp }));
    write(stamp);
    tracker.consume();
}
