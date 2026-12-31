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

const suiteOnPosix = process.platform === 'win32' ? suite.skip : suite;

suiteOnPosix('Git hooks (real git)', function () {
    this.timeout(60_000);

    let root = '';
    let hooksDir = '';
    let repo = '';

    function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}, input = ''): { status: number | null; out: string } {
        // Only what would leak the surrounding repo or agent: identity and signing setup must stay.
        const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_(?!CONFIG|AUTHOR|COMMITTER)|CLAUDE|COPILOT_CLI$|COPILOT_AGENT_SESSION_ID$|AI_TRACKER_)/.test(key)));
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
        writeHook(runner, runnerScript(handler));
        writeHook(path.join(hooksDir, 'commit-msg'), commitMsgHook(runner));
        writeHook(path.join(hooksDir, 'prepare-commit-msg'), prepareCommitMsgHook(null, runner));
        for (const name of PASSTHROUGH_HOOKS) { writeHook(path.join(hooksDir, name), passthroughHook(name, null)); }
        fs.writeFileSync(path.join(root, 'gitconfig'), `[user]\n\tname = Test\n\temail = test@example.com\n[core]\n\thooksPath = ${hooksDir}\n`);
        repo = newRepo('repo');
    });

    teardown(() => fs.rmSync(root, { recursive: true, force: true }));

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
