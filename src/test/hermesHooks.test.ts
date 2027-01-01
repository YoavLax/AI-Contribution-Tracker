import * as assert from 'assert';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { editHermesConfig, findHermesHomes, hasHermesHooks, installHermesHookScript, updateHermesConfig } from '../hermes-hooks';

const COMMAND = '"/home/o\'neil b/globalStorage/copilot-hooks/hermes-hook.sh"';
const EVENTS = ['pre_llm_call', 'subagent_start', 'subagent_stop', 'on_session_end'];

suite('Hermes hooks in config.yaml', () => {
    const count = (text: string): number => text.split('copilot-hooks/hermes-hook.sh').length - 1;

    test('adding and removing leaves everything else byte for byte', () => {
        const configs = [
            '',
            '---\nmodel:\n  default: x # why\nperm: 0644\non: yes\n',
            '# top\nhooks:\n  # mine\n  pre_llm_call:\n  - command: /x/y.sh # why\n    timeout: 5\n  # last of mine\n\n# about b\nb:\n- 1\n',
            'hooks:\n    pre_tool_call:\n        - matcher: "terminal"\n          command: "~/.x.sh"\n\n\nb:  3   # odd\n',
            'a: 1\r\nhooks:\r\n  on_session_end:\r\n    - command: |\r\n        foo\r\n        bar\r\nb: 1\r\n',
        ];
        for (const config of configs) {
            const added = editHermesConfig(config, COMMAND);
            assert.strictEqual(count(added), EVENTS.length, added);
            assert.strictEqual(editHermesConfig(added, COMMAND), added);
            assert.strictEqual(count(editHermesConfig(added, COMMAND.replace('home', 'mnt'))), EVENTS.length, 'hooks of another editor are replaced');
            assert.strictEqual(editHermesConfig(added, null), config);
            assert.strictEqual(added.includes('\r\n'), !/[^\r]\n/.test(added));
        }
    });

    test('empty sections are filled in', () => {
        for (const config of ['a: 1', 'a: 1\nhooks:\nb: 2\n', 'hooks: {} # none\n\n# note\nb: 2\n', 'a: 1\nhooks:', 'hooks:\n  pre_llm_call:\n  on_session_end: [] # x\n']) {
            assert.strictEqual(count(editHermesConfig(config, COMMAND)), EVENTS.length, config);
        }
    });

    test('a config that cannot be edited line by line is refused', () => {
        for (const config of ['hooks: {pre_llm_call: [{command: a}]}\n', 'hooks: [1]\n', 'hooks:\n  pre_llm_call: x\n', 'a: 1\na: 2\n', 'x: &h\n  pre_llm_call: []\nhooks: *h\n', '{a: 1}\n']) {
            assert.throws(() => editHermesConfig(config, COMMAND), /config\.yaml/, config);
        }
    });

    test('a profile keeps its file mode and a backup; the installed script answers Hermes', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aitrack hermes-'));
        try {
            const home = path.join(root, 'profiles', 'work');
            const file = path.join(home, 'config.yaml');
            fs.mkdirSync(home, { recursive: true });
            fs.writeFileSync(file, 'api_key: x\n', { mode: 0o600 });
            assert.ok(findHermesHomes({ HERMES_HOME: root }).includes(home));

            const hooksDir = path.join(root, 'copilot-hooks');
            fs.mkdirSync(hooksDir);
            const command = installHermesHookScript(hooksDir);
            assert.strictEqual(updateHermesConfig(home, command), true);
            assert.strictEqual(updateHermesConfig(home, command), false);
            assert.ok(hasHermesHooks(home));
            assert.strictEqual(fs.readFileSync(`${file}.ai-tracker-backup`, 'utf8'), 'api_key: x\n');
            if (process.platform !== 'win32') {
                assert.deepStrictEqual([file, `${file}.ai-tracker-backup`].map((f) => fs.statSync(f).mode & 0o777), [0o600, 0o600]);
                // Without the runner, as after uninstalling the extension, Hermes still gets its answer.
                assert.strictEqual(spawnSync('sh', ['-c', command], { encoding: 'utf8' }).stdout.trim(), '{}');
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
