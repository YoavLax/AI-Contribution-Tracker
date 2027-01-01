/** Runs real git with the generated hooks and the built hook-handler (dist/hook-handler.js). */
import * as assert from 'assert';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as esbuild from 'esbuild';
import {
    BRIDGED_HOOKS, bridgedHook, bridgeTarget, commitMsgHook, PASSTHROUGH_HOOKS, passthroughHook, prepareCommitMsgHook, RUNNER_NAME, runnerScript,
} from '../git-hook-templates';

const HANDLER = path.resolve(__dirname, '..', '..', 'dist', 'hook-handler.js');
const MARKER = /^Impacted by AI/m;
const CLAUDE_SID = '11111111-2222-4333-8444-555555555555';

/** Agents credit themselves this way; the marker must not break the trailer. */
const CO_AUTHOR = 'Co-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>';

suite('Git hooks (real git)', function () {
    this.timeout(60_000);

    let root = '';
    let hooksDir = '';
    let repo = '';

    function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}, input = ''): { status: number | null; out: string } {
        // Only what would leak the surrounding repo or agent: identity and signing setup must stay.
        const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_(?!CONFIG|AUTHOR|COMMITTER)|CLAUDE|COPILOT_CLI$|COPILOT_AGENT_SESSION_ID$|AI_TRACKER_|HERMES_|AI_AGENT$)/.test(key)));
        const result = spawnSync(cmd, args, {
            cwd, input, encoding: 'utf8',
            env: { ...inherited, HOME: root, CLAUDE_CONFIG_DIR: path.join(root, 'claude'), GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_EDITOR: 'false', ...env },
        });
        return { status: result.status, out: `${result.stdout}${result.stderr}` };
    }

    function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
        const { status, out } = run('git', args, cwd, env);
        assert.strictEqual(status, 0, `git ${args.join(' ')}: ${out}`);
        return out.trim();
    }

    /** An agent hook event, sent the way Copilot and Claude Code do. */
    function agent(cwd: string, hookEventName: string, extra: object = {}): void {
        const payload = { hookEventName, cwd, sessionId: 'copilot-1', timestamp: new Date().toISOString(), ...extra };
        const { status, out } = run('node', [path.join(root, 'copilot-hooks', 'hook-handler.js')], cwd, {}, JSON.stringify(payload));
        assert.strictEqual(status, 0, out);
    }

    function prompt(cwd: string, extra: object = {}): void {
        agent(cwd, 'SessionStart', { source: 'new', ...extra });
        agent(cwd, 'UserPromptSubmit', { prompt: 'do it', ...extra });
    }

    function newRepo(name: string): string {
        const dir = path.join(root, name);
        fs.mkdirSync(dir, { recursive: true });
        git(dir, ['init', '-q', '-b', 'main']);
        edit(dir, 'base.txt', 'base', { old: true });
        commit(dir, 'init');
        return dir;
    }

    /** `old` backdates the file: written by a human before the agent did anything. */
    function edit(dir: string, file: string, content = `${Math.random()}`, options: { old?: boolean } = {}): void {
        fs.writeFileSync(path.join(dir, file), content);
        if (options.old) { fs.utimesSync(path.join(dir, file), 1_000_000, 1_000_000); }
        git(dir, ['add', file]);
    }

    function commit(dir: string, subject: string, args: string[] = [], env: NodeJS.ProcessEnv = {}): string {
        git(dir, ['commit', '-qm', subject, '-m', CO_AUTHOR, ...args], env);
        const text = message(dir);
        assert.ok(git(dir, ['log', '-1', '--format=%(trailers:only)']).includes(CO_AUTHOR), text);
        return text;
    }

    function message(dir: string, rev = 'HEAD'): string {
        return git(dir, ['log', '-1', '--format=%B', rev]);
    }

    function markers(text: string): number {
        return (text.match(/^Impacted by AI/gm) ?? []).length;
    }

    /** Close a turn far enough in the past that later edits cannot fall into it. */
    function endTurnInPast(id = 'copilot-1'): void {
        const file = path.join(root, 'agent-sessions', `${id}.json`);
        const session = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (const turn of session.turns) { turn.start -= 3600_000; turn.end = (turn.end ?? Date.now()) - 3600_000; }
        fs.writeFileSync(file, JSON.stringify(session));
    }

    /** Longer than the slack allowed between a file's time and the start of a turn. */
    function pause(): void {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);
    }

    function writeHook(file: string, body: string): void {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, body, { mode: 0o755 });
    }

    setup(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aitrack-git-')));
        hooksDir = path.join(root, 'git-hooks');
        const handler = path.join(root, 'copilot-hooks', 'hook-handler.js');
        fs.mkdirSync(path.dirname(handler));
        fs.copyFileSync(HANDLER, handler);
        const runner = path.join(hooksDir, RUNNER_NAME);
        writeHook(runner, runnerScript(handler.replace(/\\/g, '/')));
        writeHook(path.join(hooksDir, 'commit-msg'), commitMsgHook(runner));
        writeHook(path.join(hooksDir, 'prepare-commit-msg'), prepareCommitMsgHook(null, runner));
        for (const name of PASSTHROUGH_HOOKS) { writeHook(path.join(hooksDir, name), passthroughHook(name, null)); }
        fs.writeFileSync(path.join(root, 'gitconfig'), `[user]\n\tname = Test\n\temail = test@example.com\n[core]\n\thooksPath = ${hooksDir.replace(/\\/g, '/')}\n`);
        repo = newRepo('repo');
    });

    // Not rmSync: on Windows it cannot delete git's read-only objects.
    teardown(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 }));

    // ─── Every commit of an agent turn ─────────────────────────────────────

    test('every commit of one Copilot prompt is marked, also with --no-verify', () => {
        prompt(repo);
        const texts = [1, 2, 3, 4, 5].map((n) => { edit(repo, `f${n}`); return commit(repo, `c${n}`, n % 2 ? [] : ['--no-verify']); });
        assert.deepStrictEqual(texts.map(markers), [1, 1, 1, 1, 1], texts.join('\n---\n'));
        assert.match(texts[0], /Agent mode: copilot \| Prompts: 1/);
        assert.match(texts[1], /Agent mode: copilot\b/);
    });

    test('every commit of one Claude prompt is marked, run by Claude or by the user', () => {
        const claude = { sessionId: undefined, session_id: CLAUDE_SID, transcript_path: path.join(root, 'claude', 'projects', 'p', `${CLAUDE_SID}.jsonl`) };
        prompt(repo, { ...claude, source: 'startup' });
        const env = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: CLAUDE_SID };
        for (const [n, runBy] of [env, env, {}, {}].entries()) {
            edit(repo, `f${n}`);
            assert.match(commit(repo, `c${n}`, [], runBy), /^Impacted by AI \(Agent mode: claude/m, `commit ${n}`);
        }
    });

    test('a commit that only deletes files during the turn is marked', () => {
        prompt(repo);
        edit(repo, 'a');
        commit(repo, 'first');
        git(repo, ['rm', '-q', 'base.txt']);
        assert.match(commit(repo, 'remove'), MARKER);
    });

    test('a second prompt after a commit still names the agent', () => {
        prompt(repo);
        edit(repo, 'a');
        commit(repo, 'first');
        agent(repo, 'Stop');
        agent(repo, 'UserPromptSubmit', { prompt: 'more' });
        edit(repo, 'b');
        assert.match(commit(repo, 'second'), /Agent mode: copilot \| Prompts: 1/);
    });

    test('edits left over after the commit are marked when committed after the turn', () => {
        prompt(repo);
        edit(repo, 'a');
        commit(repo, 'first');
        edit(repo, 'b');
        agent(repo, 'Stop');
        endTurnInPast();
        assert.match(commit(repo, 'second'), MARKER);
    });

    // ─── Hermes Agent ──────────────────────────────────────────────────────

    const HERMES_ID = `local-${'ab12'.repeat(16)}`;
    const hermesHome = (): string => path.join(root, 'hermes');
    const hermesEnv = (id = HERMES_ID): NodeJS.ProcessEnv => ({ HERMES_AGENT: 'true', AI_AGENT: 'hermes-agent', HERMES_HOME: hermesHome(), HERMES_SESSION_ID: id });

    /** Run SQL on a database with the tables of Hermes's own; `now` is the current time in seconds. */
    function hermesDb(sql: string): void {
        fs.mkdirSync(hermesHome(), { recursive: true });
        const script = `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]); db.exec(\`
            CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, parent_session_id TEXT, end_reason TEXT, model TEXT, started_at REAL);
            CREATE TABLE IF NOT EXISTS messages (session_id TEXT, role TEXT, timestamp REAL, display_kind TEXT, _compressed_summary INTEGER DEFAULT 0, observed INTEGER DEFAULT 0);
            CREATE TABLE IF NOT EXISTS session_model_usage (session_id TEXT, model TEXT, task TEXT DEFAULT '', input_tokens INTEGER, output_tokens INTEGER,
                cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0, reasoning_tokens INTEGER DEFAULT 0, first_seen REAL DEFAULT 0);\`);
            db.exec(process.argv[2].replaceAll('now', String(Date.now() / 1000)));`;
        const { status, out } = run('node', ['-e', script, path.join(hermesHome(), 'state.db'), sql], root);
        assert.strictEqual(status, 0, out);
    }

    function hermesHook(event: string, cwd: string, extra: object = {}): void {
        const payload = { hook_event_name: event, session_id: HERMES_ID, cwd: root, extra: { terminal_cwd: cwd, user_message: 'top secret', ...extra } };
        const { status, out } = run('node', [path.join(root, 'copilot-hooks', 'hook-handler.js'), 'hermes-hook'], root, { HERMES_HOME: hermesHome() }, JSON.stringify(payload));
        assert.deepStrictEqual([status, out], [0, '{}']);
    }

    const HERMES_TURN = `INSERT INTO sessions VALUES ('${HERMES_ID}', 'cli', NULL, NULL, 'hermes-4', now);
        INSERT INTO messages (session_id, role, timestamp) VALUES ('${HERMES_ID}', 'user', now), ('${HERMES_ID}', 'assistant', now);
        INSERT INTO session_model_usage (session_id, model, input_tokens, output_tokens, cache_read_tokens) VALUES ('${HERMES_ID}', 'hermes-4', 600, 50, 400);`;

    test('every commit Hermes makes is marked, each token counted once', () => {
        hermesDb(HERMES_TURN);
        edit(repo, 'a.txt');
        assert.match(commit(repo, 'one', [], hermesEnv()), /\(Agent mode: hermes \| Model: hermes-4 \| Prompts: 1 \| Tokens: hermes-4: 1k in\/50 out \(400 cached\)\)/);
        hermesDb('UPDATE session_model_usage SET input_tokens = input_tokens + 2000, output_tokens = 75');
        edit(repo, 'b.txt');
        assert.match(commit(repo, 'two', ['--no-verify'], hermesEnv()), /\(Agent mode: hermes \| Model: hermes-4 \| Tokens: hermes-4: 2k in\/25 out\)/);
        edit(repo, 'c.txt');
        assert.match(commit(repo, 'three', [], hermesEnv()), /\(Agent mode: hermes\)/);
        edit(repo, 'mine.txt');
        assert.strictEqual(markers(commit(repo, 'by a person')), 0);
    });

    test('a commit by a Hermes sub-agent counts the whole session, without its side work', () => {
        hermesDb(`${HERMES_TURN}
            UPDATE sessions SET end_reason = 'compression';
            INSERT INTO sessions VALUES ('next', 'cli', '${HERMES_ID}', NULL, 'hermes-4', now), ('child', 'subagent', 'next', NULL, 'small', now), ('fork', 'cli', 'next', NULL, 'other', now);
            INSERT INTO messages (session_id, role, timestamp, display_kind, _compressed_summary) VALUES
                ('next', 'user', now + 0, 'notice', 0), ('next', 'user', now - 1, NULL, 1), ('child', 'user', now, NULL, 0), ('fork', 'user', now, NULL, 0);
            INSERT INTO session_model_usage (session_id, model, task, input_tokens, output_tokens) VALUES
                ('child', 'small', '', 3000, 30), ('next', 'titler', 'title_generation', 1000, 10), ('fork', 'other', '', 9000, 90);`);
        edit(repo, 'a.txt');
        const text = commit(repo, 'one', [], hermesEnv('child'));
        assert.match(text, /Model: hermes-4 \| Prompts: 1 \| sub-Agent models: small \| sub-Agent prompts: 1 \|/);
        assert.match(text, /titler: 1k in/);
        assert.doesNotMatch(text, /other/);
    });

    test('Hermes commits are marked when its database or session id is unusable', () => {
        for (const [i, id] of [HERMES_ID, '../../etc', ''].entries()) {
            edit(repo, `${i}.txt`);
            assert.match(commit(repo, 'x', [], hermesEnv(id)), /^Impacted by AI \(Agent mode: hermes\)$/m);
        }
    });

    test('of Hermes and an agent around or inside it, the one at work is credited', () => {
        const claudeId = '11111111-2222-4333-8444-555555555555';
        const both = { ...hermesEnv(), CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: claudeId };
        const agentOf = (env: NodeJS.ProcessEnv): string | undefined => {
            edit(repo, 'a.txt');
            return /Agent mode: ([^|)]+)/.exec(commit(repo, 'x', [], env))?.[1].trim();
        };
        const claude = (event: string): void => {
            agent(path.dirname(repo), event, { sessionId: claudeId, transcript_path: path.join(root, 'claude', 'projects', 'p', `${claudeId}.jsonl`) });
        };
        hermesDb(HERMES_TURN);
        assert.strictEqual(agentOf(both), 'hermes', 'only the variables of Claude');
        assert.strictEqual(agentOf({ ...hermesEnv(), COPILOT_CLI: '1' }), 'hermes', 'only the variable of Copilot');
        claude('UserPromptSubmit');
        assert.strictEqual(agentOf(both), 'claude', 'Claude started by Hermes');
        pause();
        hermesDb(`INSERT INTO messages (session_id, role, timestamp) VALUES ('${HERMES_ID}', 'user', now)`);
        assert.match(agentOf(both) ?? '', /hermes/, 'Hermes started by Claude');
    });

    test('with hooks, a person committing Hermes edits gets a marker, a question leaves none', () => {
        hermesDb(HERMES_TURN);
        edit(repo, 'mine.txt');
        pause();
        hermesHook('pre_llm_call', repo);
        hermesHook('on_session_end', repo);
        assert.strictEqual(markers(commit(repo, 'mine')), 0);

        hermesHook('pre_llm_call', repo);
        edit(repo, 'a.txt');
        hermesHook('pre_llm_call', repo, { platform: 'subagent' });
        hermesHook('on_session_end', repo);
        assert.match(commit(repo, 'its work'), /Agent mode: hermes \| Model: hermes-4 \| Prompts: 1/);

        const stored = fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.json'));
        assert.ok(stored.some((file) => file.includes(HERMES_ID)));
        for (const file of stored) { assert.ok(!fs.readFileSync(path.join(root, file), 'utf8').includes('top secret'), file); }
    });

    test('a Hermes chat in the home folder does not claim the repos below it', () => {
        hermesDb(HERMES_TURN);
        const home = fs.realpathSync(root);
        const env = process.platform === 'win32' ? { USERPROFILE: home } : { HOME: home };
        const payload = JSON.stringify({ hook_event_name: 'pre_llm_call', session_id: HERMES_ID, extra: { terminal_cwd: home } });
        run('node', [path.join(root, 'copilot-hooks', 'hook-handler.js'), 'hermes-hook'], root, { HERMES_HOME: hermesHome(), ...env }, payload);
        edit(repo, 'a.txt');
        assert.strictEqual(markers(commit(repo, 'mine')), 0);
    });

    // ─── Human commits stay unmarked ───────────────────────────────────────

    test('human commits are not marked', () => {
        edit(repo, 'a');
        assert.doesNotMatch(commit(repo, 'before any agent'), MARKER);

        agent(repo, 'SessionStart', { source: 'new' });
        edit(repo, 'b', 'x', { old: true });
        assert.doesNotMatch(commit(repo, 'session opened only'), MARKER);

        agent(repo, 'UserPromptSubmit', { prompt: 'do it' });
        edit(repo, 'c');
        assert.match(commit(repo, 'agent work', ['--no-verify']), MARKER);
        agent(repo, 'Stop');
        endTurnInPast();
        edit(repo, 'd');
        assert.doesNotMatch(commit(repo, 'after the turn'), MARKER);

        const other = newRepo('other');
        edit(other, 'a');
        assert.doesNotMatch(commit(other, 'unrelated repo'), MARKER);
    });

    // ─── Turns that change no files ────────────────────────────────────────

    /** Claude Code sends the transcript path, and its transcripts tell what a session did. */
    const CLAUDE = { sessionId: CLAUDE_SID, transcript_path: `/home/me/.claude/projects/p/${CLAUDE_SID}.jsonl` };

    function answer(): void {
        const file = path.join(root, 'claude', 'projects', 'p', `${CLAUDE_SID}.jsonl`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, `${JSON.stringify({
            type: 'assistant', sessionId: CLAUDE_SID, timestamp: new Date().toISOString(), requestId: `r${Math.random()}`,
            message: { id: `m${Math.random()}`, model: 'claude-opus-4-8', role: 'assistant', type: 'message', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5000, output_tokens: 1000 } },
        })}\n`);
    }

    for (const [name, extra, id] of [['Copilot', {}, 'copilot-1'], ['Claude', CLAUDE, CLAUDE_SID]] as const) {
        test(`a ${name} turn that changes no files does not mark the next human commit`, () => {
            edit(repo, 'before');
            for (let i = 0; i < 2; i++) {
                pause();
                prompt(repo, extra);
                answer();
                agent(repo, 'Stop', extra);
                endTurnInPast(id);
                edit(repo, `after${i}`);
            }
            assert.doesNotMatch(commit(repo, 'human work'), MARKER);
            prompt(repo, extra);
            edit(repo, 'a');
            assert.match(commit(repo, 'agent work'), new RegExp(`Agent mode: ${name.toLowerCase()}`));
        });

        test(`a ${name} question after uncommitted work keeps the marker of that work`, () => {
            prompt(repo, extra);
            fs.rmSync(path.join(repo, 'base.txt'));
            answer();
            agent(repo, 'Stop', extra);
            prompt(repo, extra);
            agent(repo, 'Stop', extra);
            endTurnInPast(id);
            git(repo, ['add', '-A']);
            edit(repo, 'human');
            assert.match(commit(repo, 'work'), new RegExp(`Agent mode: ${name.toLowerCase()}`));
        });
    }

    for (const [name, id, send] of [
        ['Claude', CLAUDE_SID, (event, dir) => { if (event === 'Stop') { answer(); } agent(dir, event, { prompt: 'do it', ...CLAUDE }); }],
        ['Hermes', HERMES_ID, (event, dir) => hermesHook(event === 'Stop' ? 'on_session_end' : 'pre_llm_call', dir)],
    ] as Array<[string, string, (event: 'UserPromptSubmit' | 'Stop', dir: string) => void]>) {
        test(`a ${name} turn that ends in another folder only marks the repos it changed`, () => {
            hermesDb(HERMES_TURN);
            const other = newRepo('other');
            for (const end of [other, root]) {
                edit(repo, 'before');
                pause();
                send('UserPromptSubmit', repo);
                send('Stop', end);
                endTurnInPast(id);
                assert.doesNotMatch(commit(repo, 'human work'), MARKER);
            }
            pause();
            send('UserPromptSubmit', repo);
            edit(repo, 'a');
            send('Stop', other);
            endTurnInPast(id);
            edit(other, 'b');
            assert.doesNotMatch(commit(other, 'human work'), MARKER);
            assert.match(commit(repo, 'agent work'), new RegExp(`Agent mode: ${name.toLowerCase()}`));
        });
    }

    test('a question above several repos keeps the work of another session\'s sub-agent', () => {
        const ws = path.join(root, 'ws');
        const a = newRepo('ws/a');
        prompt(ws);
        agent(ws, 'SubagentStart', { agent_type: 'explore' });
        agent(ws, 'Stop');
        endTurnInPast();
        prompt(ws, { sessionId: 'copilot-2' });
        agent(ws, 'Stop', { sessionId: 'copilot-2' });
        endTurnInPast('copilot-2');
        edit(a, 'x');
        assert.match(commit(a, 'work'), MARKER);
    });

    test('a session above several repos only leaves work behind when it changed one of them', () => {
        const ws = path.join(root, 'ws');
        const [a, b] = [newRepo('ws/a'), newRepo('ws/b')];
        prompt(ws);
        agent(ws, 'Stop');
        endTurnInPast();
        edit(a, 'human');
        assert.doesNotMatch(commit(a, 'human work'), MARKER);

        prompt(ws);
        edit(b, 'x');
        agent(ws, 'Stop');
        endTurnInPast();
        edit(a, 'more');
        assert.doesNotMatch(commit(a, 'more human work'), MARKER);
        edit(b, 'x'); // touched up by the user
        assert.match(commit(b, 'work'), /Prompts: 2/);
    });

    for (const [name, extra, id] of [['Copilot', {}, 'copilot-1'], ['Claude', CLAUDE, CLAUDE_SID]] as const) {
        const turn = (work: () => void): void => {
            prompt(repo, extra);
            work();
            answer();
            agent(repo, 'Stop', extra);
            endTurnInPast(id);
        };
        const mode = new RegExp(`Agent mode: ${name.toLowerCase()}`);

        test(`${name} work that is stashed during a question keeps its marker`, () => {
            turn(() => edit(repo, 'a'));
            git(repo, ['stash', '-q', '-u']);
            pause();
            turn(() => { /* question */ });
            git(repo, ['stash', 'pop', '-q']);
            git(repo, ['add', '-A']);
            assert.match(commit(repo, 'work'), mode);
        });

        test(`${name} changes that keep the old modification time are marked`, () => {
            fs.writeFileSync(path.join(root, 'template'), 'x');
            fs.utimesSync(path.join(root, 'template'), 1_000_000, 1_000_000);
            const base = path.join(repo, 'base.txt');
            const works: Array<() => void> = [
                ...(process.platform === 'win32' ? [] : [() => fs.chmodSync(base, 0o755)]),
                () => {
                    fs.copyFileSync(path.join(root, 'template'), path.join(repo, 'copied'));
                    fs.utimesSync(path.join(repo, 'copied'), 1_000_000, 1_000_000);
                },
                () => fs.renameSync(path.join(repo, 'draft'), path.join(repo, 'docs')),
            ];
            fs.mkdirSync(path.join(repo, 'draft'));
            fs.writeFileSync(path.join(repo, 'draft', 'a.md'), 'x');
            fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'draft\n');
            for (const work of works) {
                pause();
                turn(work);
                git(repo, ['add', '-A']);
                assert.match(commit(repo, 'work'), mode);
            }
        });

        test(`a ${name} sub-agent that outlives its turn is marked, before and after it stops`, () => {
            for (const stops of [false, true]) {
                pause();
                turn(() => agent(repo, 'SubagentStart', { ...extra, agent_type: 'explore' }));
                edit(repo, `a${stops}`);
                if (stops) { agent(repo, 'SubagentStop', { ...extra, agent_type: 'explore' }); }
                assert.match(commit(repo, 'work'), mode);
            }
        });

        test(`a file that a ${name} turn left out of its commit is marked after a question`, () => {
            turn(() => { edit(repo, 'a'); edit(repo, 'b'); git(repo, ['reset', '-q', 'b']); commit(repo, 'first'); });
            pause();
            turn(() => { /* question */ });
            edit(repo, 'b', 'touched up by the user');
            assert.match(commit(repo, 'rest'), mode);
        });

        test(`a file left out of the second commit of a ${name} turn is marked after a question`, () => {
            turn(() => {
                for (const file of ['a', 'b']) { edit(repo, file); if (file === 'a') { commit(repo, 'first'); } }
                edit(repo, 'c');
                git(repo, ['reset', '-q', 'c']);
                commit(repo, 'second');
            });
            pause();
            turn(() => { /* question */ });
            edit(repo, 'c', 'touched up by the user');
            assert.match(commit(repo, 'rest'), mode);
        });

        test(`a commit does not forget a running ${name} sub-agent, but one that crashed long ago is ignored`, () => {
            turn(() => { edit(repo, 'a'); agent(repo, 'SubagentStart', { ...extra, agent_type: 'explore' }); });
            assert.match(commit(repo, 'first'), mode);
            const question = (): void => {
                pause();
                agent(repo, 'UserPromptSubmit', { prompt: 'x', ...extra });
                answer();
                agent(repo, 'Stop', extra);
                endTurnInPast(id);
            };
            question();
            edit(repo, 'b');
            assert.match(commit(repo, 'second'), mode);
            const file = path.join(root, 'agent-sessions', `${id}.json`);
            const session = JSON.parse(fs.readFileSync(file, 'utf8'));
            fs.writeFileSync(file, JSON.stringify({ ...session, subagents: [Date.now() - 2 * 3600_000] }));
            question();
            edit(repo, 'c');
            assert.doesNotMatch(commit(repo, 'human work'), MARKER);
        });

        test(`a ${name} sub-agent that never reported its end expires, also when others follow`, () => {
            const file = path.join(root, 'agent-sessions', `${id}.json`);
            turn(() => { agent(repo, 'SubagentStart', { ...extra, agent_type: 'explore' }); edit(repo, 'a'); commit(repo, 'work'); });
            for (let round = 0; round < 2; round++) {
                const session = JSON.parse(fs.readFileSync(file, 'utf8'));
                fs.writeFileSync(file, JSON.stringify({ ...session, subagents: session.subagents.map((start: number) => start - 40 * 60_000) }));
                pause();
                turn(() => { for (const event of ['SubagentStart', 'SubagentStop']) { agent(repo, event, { ...extra, agent_type: 'explore' }); } });
            }
            edit(repo, 'human');
            assert.doesNotMatch(commit(repo, 'human work'), MARKER);
        });

        test(`a ${name} sub-agent that stops in another worktree is no longer running`, () => {
            const worktree = path.join(root, 'wt');
            git(repo, ['worktree', 'add', '-q', worktree]);
            turn(() => {
                agent(repo, 'SubagentStart', { ...extra, agent_type: 'explore' });
                edit(repo, 'a');
                agent(worktree, 'SubagentStop', { ...extra, agent_type: 'explore' });
                commit(repo, 'work');
            });
            pause();
            turn(() => { /* question */ });
            edit(repo, 'human');
            assert.doesNotMatch(commit(repo, 'human work'), MARKER);
        });

        test(`old human files next to ${name} work do not mark the next human commit`, () => {
            fs.mkdirSync(path.join(repo, 'src'));
            edit(repo, 'src/tracked', 'x', { old: true });
            commit(repo, 'human');
            fs.writeFileSync(path.join(repo, 'src', 'notes'), 'x');
            pause();
            turn(() => { edit(repo, 'src/new'); commit(repo, 'work'); fs.writeFileSync(path.join(repo, 'src', 'tmp'), ''); fs.rmSync(path.join(repo, 'src', 'tmp')); });
            edit(repo, 'human');
            assert.doesNotMatch(commit(repo, 'human work'), MARKER);
        });

        test(`a submodule only counts for ${name} when the turn changed it`, () => {
            const sub = path.join(repo, 'sub');
            git(repo, ['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', newRepo('lib'), 'sub']);
            commit(repo, 'human: add submodule');
            fs.writeFileSync(path.join(sub, 'base.txt'), 'old human change');
            pause();
            turn(() => { edit(repo, 'a'); commit(repo, 'work'); });
            edit(repo, 'human');
            assert.doesNotMatch(commit(repo, 'human work'), MARKER);

            pause();
            turn(() => { edit(sub, 'b'); commit(sub, 'work in the submodule'); });
            git(repo, ['add', 'sub']);
            assert.match(commit(repo, 'update submodule'), mode);
        });

        test(`a ${name} sub-agent still running during a question keeps its work pending`, () => {
            turn(() => agent(repo, 'SubagentStart', { ...extra, agent_type: 'explore' }));
            pause();
            turn(() => { /* question */ });
            edit(repo, 'a');
            assert.match(commit(repo, 'work'), mode);
        });

        test(`a ${name} sub-agent that changes nothing after its turn leaves nothing pending`, () => {
            turn(() => agent(repo, 'SubagentStart', { ...extra, agent_type: 'explore' }));
            agent(repo, 'SubagentStop', { ...extra, agent_type: 'explore' });
            edit(repo, 'a');
            assert.doesNotMatch(commit(repo, 'human work'), MARKER);
        });

        test(`${name} edits are marked when the prompt was never reported`, () => {
            agent(repo, 'SessionStart', { source: 'new', ...extra });
            edit(repo, 'a');
            pause();
            answer();
            agent(repo, 'Stop', extra);
            assert.match(commit(repo, 'work'), mode);
        });

        test(`${name} files left out of a commit are still marked after a question; later human work is not`, () => {
            turn(() => { edit(repo, 'a'); fs.writeFileSync(path.join(repo, 'b'), 'x'); });
            assert.match(commit(repo, 'part'), mode);
            pause();
            turn(() => { /* question */ });
            edit(repo, 'b');
            assert.match(commit(repo, 'rest'), mode);
            edit(repo, 'human');
            pause();
            turn(() => { /* question */ });
            assert.doesNotMatch(commit(repo, 'human work'), MARKER);
        });

        test(`a ${name} turn that commits its sub-agent's work leaves nothing pending`, () => {
            prompt(repo, extra);
            edit(repo, 'a');
            answer();
            assert.match(commit(repo, 'work'), mode);
            pause();
            agent(repo, 'SubagentStart', { ...extra, agent_type: 'explore' });
            agent(repo, 'SubagentStop', { ...extra, agent_type: 'explore' });
            answer();
            agent(repo, 'Stop', extra);
            endTurnInPast(id);
            edit(repo, 'b');
            assert.doesNotMatch(commit(repo, 'human work'), MARKER);
        });
    }

    test('a session above its repos marks work in repos it did not check, whatever other sessions ask', () => {
        const ws = path.join(root, 'ws');
        const deep = newRepo('ws/group/deep');
        const outside = newRepo('elsewhere');
        newRepo('ws/a');
        newRepo('other/c');
        for (const target of [deep, outside]) {
            pause();
            prompt(ws);
            edit(target, 'x');
            agent(ws, 'Stop');
            endTurnInPast();
            prompt(path.join(root, 'other'), { sessionId: 'copilot-2' });
            agent(path.join(root, 'other'), 'Stop', { sessionId: 'copilot-2' });
            endTurnInPast('copilot-2');
            edit(target, 'x'); // touched up by the user
            assert.match(commit(target, 'work'), MARKER, target);
        }
    });

    test('committing one repo during a turn above several repos keeps the marker of the others', () => {
        const ws = path.join(root, 'ws');
        const [a, b] = [newRepo('ws/a'), newRepo('ws/b')];
        prompt(ws);
        edit(a, 'x');
        edit(b, 'x');
        assert.match(commit(a, 'work'), MARKER);
        pause();
        agent(ws, 'Stop');
        endTurnInPast();
        edit(b, 'x'); // touched up by the user
        assert.match(commit(b, 'work'), MARKER);
    });

    test('work another session records while Stop looks for edits is kept', function () {
        if (process.platform === 'win32') { this.skip(); } // needs a shell script in place of git
        const slow = path.join(root, 'slow');
        writeHook(path.join(slow, 'git'), `#!/bin/sh\nPATH="\${PATH#*:}"\ncase " $* " in *" status "*) git "$@"; s=$?; sh "${slow}/during"; exit $s ;; esac\nexec git "$@"\n`);
        const stateFile = path.join(repo, '.git', 'ai-tracker-state.json');
        const flagFile = path.join(repo, '.git', 'AI_IMPACT_PENDING');
        writeHook(path.join(slow, 'during'), `#!/bin/sh\necho x > "${repo}/made"\necho "Impacted by AI (Agent mode: opencode/build)" > "${flagFile}"\necho '${JSON.stringify({ promptCount: 1, mainAgentTypes: ['opencode/build'], stateCreatedAt: new Date().toISOString(), lastUpdated: new Date().toISOString() })}' > "${stateFile}"\n`);
        prompt(repo);
        const payload = JSON.stringify({ hookEventName: 'Stop', cwd: repo, sessionId: 'copilot-1' });
        assert.strictEqual(run('node', [path.join(root, 'copilot-hooks', 'hook-handler.js')], repo, { PATH: `${slow}:${process.env.PATH}` }, payload).status, 0);
        endTurnInPast();
        git(repo, ['add', '-A']);
        assert.match(commit(repo, 'work'), /opencode\/build/);
    });

    test('a question does not discard pending OpenCode work', () => {
        edit(repo, 'generated');
        pause();
        const now = new Date().toISOString();
        fs.writeFileSync(path.join(repo, '.git', 'AI_IMPACT_PENDING'), 'Impacted by AI (Agent mode: opencode/build)\nCo-authored-by: OpenCode (m, 1p) <noreply@opencode.dev>');
        fs.writeFileSync(path.join(repo, '.git', 'ai-tracker-state.json'), JSON.stringify({ promptCount: 1, mainAgentTypes: ['opencode/build'], stateCreatedAt: now, lastUpdated: now }));
        prompt(repo);
        agent(repo, 'Stop');
        endTurnInPast();
        assert.match(commit(repo, 'work'), /opencode\/build/);
    });

    test('a question does not discard pending work recorded by an older version', () => {
        prompt(repo);
        edit(repo, 'a');
        agent(repo, 'Stop');
        const file = path.join(repo, '.git', 'ai-tracker-state.json');
        const { pendingSince, hasEdits, ...old } = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.deepStrictEqual([typeof pendingSince, hasEdits], ['number', true]);
        fs.writeFileSync(file, JSON.stringify({ ...old, stateCreatedAt: new Date(Date.now() - 7200_000).toISOString() }));
        endTurnInPast();
        const edited = Date.now() / 1000 - 3600;
        fs.utimesSync(path.join(repo, 'a'), edited, edited);
        prompt(repo, { sessionId: 'copilot-2' });
        agent(repo, 'Stop', { sessionId: 'copilot-2' });
        assert.match(commit(repo, 'work'), MARKER);
    });

    // ─── Worktrees and multiple repos ──────────────────────────────────────

    test('commits in a linked worktree and in a second repo of the workspace are marked', () => {
        const second = newRepo('second');
        const linked = path.join(root, 'linked');
        git(repo, ['worktree', 'add', '-q', linked]);
        fs.writeFileSync(path.join(root, 'workspace-groups.json'), JSON.stringify({ groups: { w: { roots: [repo, second], updatedAt: Date.now() } } }));

        prompt(repo);
        for (const dir of [linked, second, repo, linked]) {
            edit(dir, `f${Math.random()}`);
            assert.match(commit(dir, 'work'), /Agent mode: copilot/, dir);
        }
    });

    test('a session started above several repos marks commits in each of them', () => {
        const repos = [newRepo('ws/a'), newRepo('ws/b')];
        prompt(path.join(root, 'ws'));
        for (const dir of [...repos, ...repos]) {
            edit(dir, `f${Math.random()}`);
            assert.match(commit(dir, 'work'), MARKER, dir);
        }
    });

    test('a human commit leaves the work of an agent in another worktree alone', () => {
        const linked = path.join(root, 'linked');
        git(repo, ['worktree', 'add', '-q', linked]);
        edit(repo, 'human', 'x', { old: true });
        prompt(linked);
        assert.doesNotMatch(commit(repo, 'human work'), MARKER);
        edit(linked, 'a');
        assert.match(commit(linked, 'agent work'), /Prompts: 1/);
    });

    // ─── History rewriting ─────────────────────────────────────────────────

    test('rebase keeps markers, also when AI work is fixed up into a human commit', () => {
        edit(repo, 'human', 'x', { old: true });
        commit(repo, 'human work');
        prompt(repo);
        edit(repo, 'human');
        git(repo, ['commit', '-q', '--fixup', 'HEAD', '-m', CO_AUTHOR]);
        assert.match(message(repo), MARKER);
        agent(repo, 'Stop');
        endTurnInPast();

        git(repo, ['rebase', '-q', '-i', '--autosquash', 'HEAD~2'], { GIT_SEQUENCE_EDITOR: 'true' });
        assert.strictEqual(git(repo, ['rev-list', '--count', 'HEAD']), '2');
        assert.match(message(repo), /^human work/);
        assert.strictEqual(markers(message(repo)), 1);

        git(repo, ['checkout', '-q', '-b', 'side', 'HEAD~1']);
        edit(repo, 'side', 'x', { old: true });
        assert.doesNotMatch(commit(repo, 'side'), MARKER);
        git(repo, ['rebase', '-q', 'side', 'main']);
        assert.strictEqual(markers(message(repo)), 1);
    });

    test('amending never stacks markers and marks an unmarked commit', () => {
        edit(repo, 'human', 'x', { old: true });
        commit(repo, 'human work');
        prompt(repo);
        edit(repo, 'a');
        git(repo, ['commit', '-q', '--amend', '--no-edit']);
        assert.strictEqual(markers(message(repo)), 1);
        edit(repo, 'b');
        git(repo, ['commit', '-q', '--amend', '--no-edit']);
        assert.strictEqual(markers(message(repo)), 1);
    });

    test('a new message on amend keeps the marker, an empty commit does not get one', () => {
        prompt(repo);
        edit(repo, 'a');
        const marker = commit(repo, 'work').split('\n')[2];
        agent(repo, 'Stop');
        endTurnInPast();
        const reworded = commit(repo, 'better', ['--amend']);
        assert.ok(reworded.startsWith(`better\n\n${marker}\n`), reworded);
        run('sleep', ['1.1'], repo); // author dates, which tell the two apart, have whole seconds
        assert.doesNotMatch(commit(repo, 'trigger CI', ['--allow-empty']), MARKER);
    });

    test('agent work amended into a marked commit is not left for the next human commit', () => {
        for (const args of [['--no-edit'], ['-m', 'better', '-m', CO_AUTHOR]]) {
            prompt(repo);
            edit(repo, `a${args.length}`);
            commit(repo, 'work');
            agent(repo, 'UserPromptSubmit', { prompt: 'more' });
            edit(repo, `b${args.length}`);
            run('sleep', ['5.1'], repo); // sooner, a commit with changes is not recognised as an amend
            git(repo, ['commit', '-q', '--amend', ...args]);
            assert.match(message(repo), /Prompts: 2/);
            assert.strictEqual(markers(message(repo)), 1);
            agent(repo, 'Stop');
            endTurnInPast();
            edit(repo, `c${args.length}`, 'x', { old: true });
            assert.doesNotMatch(commit(repo, 'human work'), MARKER);
        }
    });

    test('an editor retry of a rejected commit includes newer agent work', () => {
        writeHook(path.join(repo, '.git', 'hooks', 'commit-msg'), '#!/bin/sh\n! grep -q "^bad" "$1"\n');
        prompt(repo);
        edit(repo, 'a');
        assert.notStrictEqual(run('git', ['commit', '-qm', 'bad', '-m', CO_AUTHOR], repo).status, 0);
        agent(repo, 'UserPromptSubmit', { prompt: 'more' });
        edit(repo, 'b');
        git(repo, ['commit', '-q'], { GIT_EDITOR: `sh -c 'printf "good\\n\\n${CO_AUTHOR}\\n" > "$1"' -` });
        assert.match(message(repo), /Prompts: 2/);
        agent(repo, 'Stop');
        endTurnInPast();
        edit(repo, 'c', 'x', { old: true });
        assert.doesNotMatch(commit(repo, 'human work'), MARKER);
    });

    test('a clean revert leaves pending work for the next commit', () => {
        edit(repo, 'human', 'x', { old: true });
        commit(repo, 'human work');
        prompt(repo);
        const sha = git(repo, ['rev-parse', 'HEAD']);
        git(repo, ['revert', '--edit', 'HEAD'], { GIT_EDITOR: `sh -c 'printf "\\n${CO_AUTHOR}\\n" >> "$1"' -` });
        assert.match(message(repo), new RegExp(`This reverts commit ${sha}`));
        assert.doesNotMatch(message(repo), MARKER);
        edit(repo, 'a');
        assert.match(commit(repo, 'work'), /Prompts: 1/);
    });

    test('a merge leaves pending work for the next commit; squash merges are marked', () => {
        git(repo, ['checkout', '-q', '-b', 'side']);
        edit(repo, 'side', 'x', { old: true });
        commit(repo, 'side');
        git(repo, ['checkout', '-q', 'main']);
        prompt(repo);
        git(repo, ['merge', '-q', '--no-ff', '-m', 'merge side', '-m', CO_AUTHOR, 'side']);
        assert.doesNotMatch(message(repo), MARKER);
        edit(repo, 'a');
        assert.match(commit(repo, 'work'), /Prompts: 1/);

        git(repo, ['checkout', '-q', '-b', 'side2']);
        edit(repo, 'b');
        commit(repo, 'side2 work');
        git(repo, ['checkout', '-q', 'main']);
        git(repo, ['merge', '-q', '--squash', 'side2']);
        assert.match(commit(repo, 'squashed'), MARKER);
    });

    // ─── Failed commits and commit linters ─────────────────────────────────

    test('a rejected commit keeps its marker for the retry', () => {
        writeHook(path.join(repo, '.git', 'hooks', 'commit-msg'), '#!/bin/sh\ngrep -q "^ok" "$1"\n');
        prompt(repo);
        edit(repo, 'a');
        assert.notStrictEqual(run('git', ['commit', '-qm', 'bad', '-m', CO_AUTHOR], repo).status, 0);
        assert.match(commit(repo, 'ok'), /Agent mode: copilot \| Prompts: 1/);
        agent(repo, 'Stop');
        endTurnInPast();
        edit(repo, 'b');
        assert.doesNotMatch(commit(repo, 'ok human'), MARKER);
    });

    test('an inline marker survives a rejected commit and a branch switch, but is used once', () => {
        writeHook(path.join(repo, '.git', 'hooks', 'commit-msg'), '#!/bin/sh\ngit symbolic-ref HEAD | grep -q feature\n');
        fs.writeFileSync(path.join(repo, '.git', 'AI_IMPACT_PENDING'), 'Impacted by AI (Inline)');
        edit(repo, 'a', 'x', { old: true });
        assert.notStrictEqual(run('git', ['commit', '-qm', 'x', '-m', CO_AUTHOR], repo).status, 0);
        git(repo, ['switch', '-q', '-c', 'feature']);
        assert.match(commit(repo, 'inline work'), /^Impacted by AI \(Inline/m);
        git(repo, ['switch', '-q', '-c', 'feature2']);
        edit(repo, 'b', 'x', { old: true });
        assert.doesNotMatch(commit(repo, 'human work'), MARKER);
    });

    test('commit linters do not see the marker of an amended or reworded commit either', () => {
        prompt(repo);
        edit(repo, 'a');
        const text = commit(repo, 'work');
        agent(repo, 'Stop');
        endTurnInPast();
        writeHook(path.join(repo, '.git', 'hooks', 'commit-msg'), '#!/bin/sh\necho x >> .git/ran\n! grep -qi "impacted by ai" "$1"\n');
        git(repo, ['commit', '-q', '--amend', '--no-edit']);
        assert.strictEqual(message(repo), text);
        git(repo, ['rebase', '-q', '-i', 'HEAD~1'], { GIT_SEQUENCE_EDITOR: 'sed -i.bak s/^pick/reword/', GIT_EDITOR: 'sed -i.bak s/^work/reworded/' });
        assert.strictEqual(message(repo), text.replace('work', 'reworded'));
        assert.strictEqual(fs.readFileSync(path.join(repo, '.git', 'ran'), 'utf8'), 'x\nx\n');
    });

    test('commit linters never see the marker', () => {
        writeHook(path.join(repo, '.git', 'hooks', 'commit-msg'), '#!/bin/sh\ncp "$1" .git/seen\n! grep -qi "impacted by ai" "$1"\n');
        prompt(repo);
        edit(repo, 'a');
        const text = commit(repo, 'subject\n\nbody');
        assert.strictEqual(markers(text), 1);
        assert.strictEqual(fs.readFileSync(path.join(repo, '.git', 'seen'), 'utf8').trim(), `subject\n\nbody\n\n${CO_AUTHOR}`);
    });

    // ─── Messages written in an editor ─────────────────────────────────────

    test('editor commits are marked once the message is written, and can still be abandoned', () => {
        fs.writeFileSync(path.join(root, 'template'), 'Ticket:\n');
        prompt(repo);
        edit(repo, 'a');
        const abandon = (args: string[]): void => assert.notStrictEqual(run('git', ['commit', ...args], repo, { GIT_EDITOR: 'true' }).status, 0, args.join(' '));
        abandon([]);
        abandon(['-v']);
        abandon(['-t', path.join(root, 'template')]);

        git(repo, ['commit', '-q', '-v'], { GIT_EDITOR: `sh -c 'printf "written\\n\\n${CO_AUTHOR}\\n" | cat - "$1" > "$1.n" && mv "$1.n" "$1"' -` });
        assert.match(message(repo), /^written\n\nImpacted by AI \(Agent mode: copilot \| Prompts: 1/);
        assert.doesNotMatch(message(repo), /diff --git/);
    });

    // ─── Coexistence with other hooks ──────────────────────────────────────

    test("the repo's own hooks run exactly once and can block", () => {
        for (const name of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-rewrite', 'post-checkout']) {
            writeHook(path.join(repo, '.git', 'hooks', name), `#!/bin/sh\necho ${name} >> .git/ran\n`);
        }
        edit(repo, 'a');
        commit(repo, 'x');
        git(repo, ['checkout', '-q', '-b', 'b']);
        git(repo, ['commit', '-q', '--amend', '-m', 'y', '-m', CO_AUTHOR, '--no-verify']);
        assert.deepStrictEqual(fs.readFileSync(path.join(repo, '.git', 'ran'), 'utf8').trim().split('\n'),
            ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-checkout', 'prepare-commit-msg', 'post-commit', 'post-rewrite']);
    });

    for (const revParse of ['--git-dir', '--path-format=absolute --git-common-dir']) {
        test(`hooks written by early 2.4.0 builds (${revParse}) are upgraded: run once, also in worktrees`, () => {
            const ran = path.join(root, 'ran');
            for (const name of ['pre-commit', 'prepare-commit-msg']) {
                const old = `#!/bin/sh\nLOCAL_HOOK="$(git rev-parse ${revParse})/hooks/${name}"\nif [ -f "$LOCAL_HOOK" ] && [ -x "$LOCAL_HOOK" ]; then\n    "$LOCAL_HOOK" "$@" || exit $?\nfi\n`;
                const upgraded = name === 'pre-commit' ? passthroughHook(name, old) : prepareCommitMsgHook(old, path.join(hooksDir, RUNNER_NAME));
                writeHook(path.join(hooksDir, name), upgraded);
                writeHook(path.join(repo, '.git', 'hooks', name), `#!/bin/sh\necho ${name} >> "${ran}"\n`);
            }
            assert.strictEqual(passthroughHook('pre-push', '#!/bin/sh\nmine\n'), '#!/bin/sh\nmine\n');
            const linked = path.join(root, 'linked');
            git(repo, ['worktree', 'add', '-q', linked]);
            for (const dir of [repo, linked]) {
                fs.rmSync(ran, { force: true });
                edit(dir, 'a');
                commit(dir, 'work');
                assert.deepStrictEqual(fs.readFileSync(ran, 'utf8').trim().split('\n'), ['pre-commit', 'prepare-commit-msg'], dir);
            }
        });
    }

    test('Husky 9 repos are bridged, although its hooks always exit', () => {
        const husky = path.join(repo, '.husky', '_');
        writeHook(path.join(husky, 'h'), '#!/usr/bin/env sh\nn=$(basename "$0")\ns=$(dirname "$(dirname "$0")")/$n\n[ ! -f "$s" ] && exit 0\nsh -e "$s" "$@"\nexit $?\n');
        for (const name of BRIDGED_HOOKS) { writeHook(path.join(husky, name), '#!/usr/bin/env sh\n. "$(dirname "$0")/h"'); }
        writeHook(path.join(repo, '.husky', 'commit-msg'), 'echo ran >> .git/ran\n! grep -q "^bad" "$1"\n');
        git(repo, ['config', 'core.hooksPath', '.husky/_']);
        for (const name of BRIDGED_HOOKS) {
            const file = path.join(husky, name);
            const once = bridgedHook(fs.readFileSync(file, 'utf8'), path.join(hooksDir, name));
            assert.ok(once);
            assert.strictEqual(bridgedHook(once, path.join(hooksDir, name)), once, 'bridging again changes nothing');
            writeHook(file, once);
        }

        prompt(repo);
        edit(repo, 'a');
        assert.notStrictEqual(run('git', ['commit', '-qm', 'bad', '-m', CO_AUTHOR], repo).status, 0);
        assert.match(commit(repo, 'good'), MARKER);
        edit(repo, 'b');
        assert.match(commit(repo, 'unverified', ['--no-verify']), MARKER);
        assert.strictEqual(fs.readFileSync(path.join(repo, '.git', 'ran'), 'utf8'), 'ran\nran\n');
    });

    test('a bridged hook with strict shell options still works', () => {
        const dir = path.join(repo, '.githooks');
        for (const name of BRIDGED_HOOKS) {
            const bridged = bridgedHook('#!/bin/bash -eu\necho ran >> .git/ran\n', path.join(hooksDir, name));
            assert.ok(bridged);
            assert.strictEqual(bridgeTarget(bridged), path.join(hooksDir, name));
            writeHook(path.join(dir, name), bridged);
        }
        git(repo, ['config', 'core.hooksPath', '.githooks']);
        prompt(repo);
        edit(repo, 'a');
        assert.match(commit(repo, 'work'), MARKER);
        assert.strictEqual(fs.readFileSync(path.join(repo, '.git', 'ran'), 'utf8'), 'ran\nran\n');
    });

    test('the OpenCode plugin and hooks of version 2.5.0 share the hooks dir without double stamps or runs', () => {
        const pluginBundle = path.join(root, 'plugin.js');
        esbuild.buildSync({
            entryPoints: [path.resolve(__dirname, '..', '..', 'packages', 'opencode-plugin', 'core.ts')],
            outfile: pluginBundle, bundle: true, platform: 'node', format: 'cjs', external: ['bun:sqlite'],
        });
        const { installHooks } = require(pluginBundle) as { installHooks: (dir: string) => void };
        const runner = path.join(hooksDir, RUNNER_NAME);
        const file = path.join(hooksDir, 'prepare-commit-msg');
        const localHook = path.join(repo, '.git', 'hooks', 'prepare-commit-msg');
        writeHook(localHook, '#!/bin/sh\necho x >> .git/ran\n');
        const v250 = `#!/bin/sh
# ai-contribution-tracker-cli passthrough
_GIT_COMMON="$(git rev-parse --git-common-dir)"
case "$_GIT_COMMON" in /*) ;; *) _GIT_COMMON="$(pwd)/$_GIT_COMMON" ;; esac
LOCAL_HOOK="$_GIT_COMMON/hooks/prepare-commit-msg"
if [ -f "$LOCAL_HOOK" ] && [ -x "$LOCAL_HOOK" ]; then
    "$LOCAL_HOOK" "$@" || exit $?
fi
`;
        const extension = (): void => writeHook(file, prepareCommitMsgHook(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null, runner));
        const plugin = (): void => installHooks(hooksDir);
        const orders = [[extension, plugin, extension], [plugin, extension, plugin]];
        for (const [n, [start, steps]] of [v250, null].flatMap((s) => orders.map((o) => [s, o] as const)).entries()) {
            fs.rmSync(file, { force: true });
            fs.rmSync(path.join(repo, '.git', 'ran'), { force: true });
            if (start) { writeHook(file, start); }
            for (const step of steps) { step(); }

            prompt(repo);
            for (const args of [[], ['--no-verify']]) {
                edit(repo, `f${Math.random()}`);
                const text = commit(repo, 'work', args);
                assert.strictEqual(markers(text), 1, `case ${n}: ${text}`);
            }
            assert.strictEqual(fs.readFileSync(path.join(repo, '.git', 'ran'), 'utf8'), 'x\nx\n', `case ${n}`);
        }

        fs.writeFileSync(path.join(repo, '.git', 'AI_IMPACT_PENDING'), 'Impacted by AI (Agent mode: opencode/build | Prompts: 1)\nCo-authored-by: OpenCode <noreply@opencode.ai>');
        edit(repo, 'z', 'x', { old: true });
        const text = commit(repo, 'opencode');
        assert.match(text, /Agent mode: opencode\/build \| Prompts: 1/);
        assert.match(text, /^Co-authored-by: OpenCode <noreply@opencode.ai>$/m);
    });

    test('without node the pending flag is still used', () => {
        prompt(repo);
        edit(repo, 'a');
        writeHook(path.join(root, 'copilot-hooks', 'hook-handler.js'), 'process.exit(1)');
        assert.match(commit(repo, 'x', ['--no-verify']), /^x\n\nImpacted by AI \(Agent mode: copilot \| Prompts: 1/);
        edit(repo, 'b');
        assert.doesNotMatch(commit(repo, 'y'), MARKER);
    });
});
