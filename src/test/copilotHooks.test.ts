import * as assert from 'assert';
import { buildCopilotHooksConfig } from '../copilotHooks';

suite('Copilot hook configuration', () => {
    test('uses supported command properties for each tracked event', () => {
        const config = buildCopilotHooksConfig('node hook-handler.js', 'node "C:\\hook-handler.js"');

        assert.strictEqual(config.version, 1);
        assert.deepStrictEqual(Object.keys(config.hooks), [
            'SessionStart',
            'UserPromptSubmit',
            'SubagentStart',
            'SubagentStop',
            'Stop'
        ]);

        const expectedHooks = [
            ['SessionStart', 10],
            ['UserPromptSubmit', 10],
            ['SubagentStart', 10],
            ['SubagentStop', 10],
            ['Stop', 15]
        ] as const;

        for (const [event, timeoutSec] of expectedHooks) {
            assert.deepStrictEqual(config.hooks[event], [{
                type: 'command',
                command: 'node hook-handler.js',
                powershell: 'node "C:\\hook-handler.js"',
                timeoutSec
            }]);
        }
    });
});
