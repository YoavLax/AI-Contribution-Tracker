/** Commands and the one-time offer to register the tracker's hooks with Hermes Agent. */
import * as path from 'path';
import * as vscode from 'vscode';
import { findHermesHomes, hasHermesHooks, installHermesHookScript, updateHermesConfig } from './hermes-hooks';
import { defaultHermesHome } from './hermes-session';

const OFFERED_KEY = 'aiTracker.hermesHooksOffered';

interface ProfileItem extends vscode.QuickPickItem { home: string }

async function pickHomes(homes: string[], title: string): Promise<string[]> {
    if (homes.length < 2) { return homes; }
    const items = homes.map((home): ProfileItem => ({
        label: home === defaultHermesHome() ? 'default' : path.basename(home), description: home, home, picked: true,
    }));
    return (await vscode.window.showQuickPick(items, { title, canPickMany: true }) ?? []).map((item) => item.home);
}

/** Change each profile's config; returns the profiles that changed. */
function update(homes: string[], command: string | null, log: vscode.OutputChannel): string[] {
    return homes.filter((home) => {
        try {
            const changed = updateHermesConfig(home, command);
            log.appendLine(`[Hermes] ${home}: ${changed ? 'config.yaml updated' : 'nothing to change'}`);
            return changed;
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            log.appendLine(`[Hermes] ${home}: ${reason}`);
            vscode.window.showErrorMessage(`AI Contribution Tracker: ${path.join(home, 'config.yaml')} was not changed: ${reason}`);
            return false;
        }
    });
}

async function enable(hooksDir: string, log: vscode.OutputChannel): Promise<void> {
    const found = findHermesHomes();
    if (found.length === 0) {
        vscode.window.showInformationMessage('Hermes Agent was not found. Set it up first, then run this command again.');
        return;
    }
    const homes = await pickHomes(found, 'Hermes profiles to add the hooks to');
    if (homes.length === 0) { return; }
    const changed = update(homes, installHermesHookScript(hooksDir), log);
    if (changed.length === 0) {
        if (homes.every(hasHermesHooks)) { vscode.window.showInformationMessage('The Hermes hooks are already enabled.'); }
        return;
    }
    const answer = await vscode.window.showInformationMessage(
        'Hooks added. Hermes asks you to approve them the next time it starts in a terminal; they do nothing until then.', 'Start Hermes');
    if (answer !== 'Start Hermes') { return; }
    for (const home of changed) {
        const env = home === defaultHermesHome() ? undefined : { HERMES_HOME: home };
        const terminal = vscode.window.createTerminal({ name: 'Hermes', env });
        terminal.show();
        terminal.sendText('hermes');
    }
}

async function remove(log: vscode.OutputChannel): Promise<void> {
    const homes = await pickHomes(findHermesHomes().filter(hasHermesHooks), 'Hermes profiles to remove the hooks from');
    const changed = update(homes, null, log);
    if (changed.length > 0) {
        vscode.window.showInformationMessage('Hermes hooks removed. Commits Hermes makes itself are still marked.');
    } else if (homes.length === 0) {
        vscode.window.showInformationMessage('There are no Hermes hooks to remove.');
    }
}

export function setupHermes(context: vscode.ExtensionContext, log: vscode.OutputChannel): void {
    const hooksDir = path.join(context.globalStorageUri.fsPath, 'copilot-hooks');
    context.subscriptions.push(
        vscode.commands.registerCommand('aiTracker.enableHermesHooks', () => enable(hooksDir, log)),
        vscode.commands.registerCommand('aiTracker.removeHermesHooks', () => remove(log)),
    );

    const homes = findHermesHomes();
    if (homes.length === 0 || homes.some(hasHermesHooks) || context.globalState.get<boolean>(OFFERED_KEY)) { return; }
    void context.globalState.update(OFFERED_KEY, true);
    vscode.window.showInformationMessage(
        'Hermes Agent found. Commits it makes are marked automatically. Add hooks to Hermes to also mark commits you make of its work?', 'Add Hooks', 'Not Now',
    ).then((answer) => answer === 'Add Hooks' ? enable(hooksDir, log) : undefined)
        .then(undefined, (error) => log.appendLine(`[Hermes] ${error}`));
}
