interface CopilotCommandHook {
    type: 'command';
    command: string;
    powershell: string;
    timeoutSec: number;
}

export function buildCopilotHooksConfig(command: string, powershell: string) {
    const hook = (timeoutSec: number): CopilotCommandHook[] => [
        { type: 'command', command, powershell, timeoutSec }
    ];

    return {
        version: 1 as const,
        hooks: {
            SessionStart: hook(10),
            UserPromptSubmit: hook(10),
            SubagentStart: hook(10),
            SubagentStop: hook(10),
            Stop: hook(15)
        }
    };
}
