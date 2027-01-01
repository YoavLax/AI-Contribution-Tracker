/**
 * Registers the tracker's hooks in Hermes's config.yaml, and removes them again.
 *
 * Only whole lines of our own are inserted and deleted; everything else stays byte for byte.
 * Hermes itself asks the user to approve each hook, and refuses a hook whose script changed
 * since. So the scripts here must not change between versions of the extension.
 */
import * as fs from 'fs';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import { Document, isMap, isScalar, isSeq, Node, Pair, parseDocument, Scalar } from 'yaml';
import { defaultHermesHome, HERMES_EVENTS } from './hermes-session';
import { writeFileAtomic } from './hook-utils';

const TIMEOUT_SECONDS = 10;
const SCRIPT = process.platform === 'win32' ? 'hermes-hook.js' : 'hermes-hook.sh';

/** Hooks of any editor the extension runs in: two sets would only do the same work twice. */
const isOurs = (command: unknown): boolean => typeof command === 'string' && /copilot-hooks[\\/]hermes-hook\.(sh|js)"?$/.test(command);

/** Write the script Hermes runs. It calls the hook handler, which updates with the extension. */
export function installHermesHookScript(hooksDir: string): string {
    const file = path.join(hooksDir, SCRIPT);
    const content = process.platform === 'win32'
        ? "require('./hook-handler.js').runHermesHook();\n"
        : '#!/bin/sh\n# AI Contribution Tracker: notes which repository a Hermes session works in.\n' +
          '"$(dirname "$0")/run-hook.sh" hermes-hook 2>/dev/null || echo "{}"\n';
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== content) { writeFileAtomic(file, content, 0o755); }
    const quoted = `"${file.replace(/\\/g, '/')}"`;
    return process.platform === 'win32' ? `node ${quoted}` : quoted;
}

/** Data folders of the Hermes profiles on this machine that have a config file. */
export function findHermesHomes(env: NodeJS.ProcessEnv = process.env): string[] {
    const homes = [defaultHermesHome(env), ...env.HERMES_HOME?.trim() ? [path.resolve(env.HERMES_HOME.trim())] : []];
    for (const root of [...homes]) {
        const profiles = path.join(root, 'profiles');
        try { homes.push(...fs.readdirSync(profiles).map((name) => path.join(profiles, name))); } catch { /* no profiles */ }
    }
    return [...new Set(homes)].filter((home) => fs.existsSync(configPath(home)));
}

const configPath = (home: string): string => path.join(home, 'config.yaml');

interface Config {
    doc: Document.Parsed;
    /** The `hooks:` line and its value, when there is one. */
    hooks: Pair<Scalar, Node | null> | undefined;
}

function parse(text: string): Config {
    const doc = parseDocument(text);
    if (doc.errors.length > 0) { throw new Error(`config.yaml is not valid: ${doc.errors[0].message}`); }
    if (doc.contents !== null && (!isMap(doc.contents) || doc.contents.flow)) { throw new Error('config.yaml has an unexpected structure'); }
    const pairs = (doc.contents?.items ?? []) as unknown as Pair<Scalar, Node | null>[];
    return { doc, hooks: pairs.find((pair) => pair.key.value === 'hooks') };
}

interface Edit { start: number; end: number; text: string }

const applyEdits = (text: string, edits: Edit[]): string => [...edits].sort((a, b) => b.start - a.start)
    .reduce((result, edit) => result.slice(0, edit.start) + edit.text + result.slice(edit.end), text);

const lineStart = (text: string, offset: number): number => text.lastIndexOf('\n', offset - 1) + 1;
/** Start of the line after the one where a node ends. A block scalar already ends there. */
const lineAfter = (text: string, end: number): number => text[end - 1] === '\n' ? end : (text.indexOf('\n', end) + 1 || text.length);

const startOf = (node: Node): number => node.range![0];
const endOf = (node: Node): number => node.range![1];
const isBlank = (node: Node | null): boolean => node === null || (isScalar(node) && node.value === null) ||
    (isMap(node) && node.items.length === 0) || (isSeq(node) && node.items.length === 0);

function eventsOf({ hooks }: Config): Pair<Scalar, Node | null>[] {
    if (!hooks || isBlank(hooks.value)) { return []; }
    if (!isMap(hooks.value) || hooks.value.flow) { throw new Error('the hooks section of config.yaml is not written as a block'); }
    return hooks.value.items as Pair<Scalar, Node | null>[];
}

function withoutOurs(text: string): string {
    const config = parse(text);
    const events = eventsOf(config);
    const edits: Edit[] = [];
    const removeLines = (first: number, end: number): void => { edits.push({ start: lineStart(text, first), end: lineAfter(text, end), text: '' }); };
    let emptied = 0;
    for (const { key, value } of events) {
        if (!isSeq(value)) { continue; }
        const ours = (value.items as Node[]).filter((entry) => isMap(entry) && isOurs(entry.get('command')));
        ours.forEach((entry) => removeLines(startOf(entry), endOf(entry)));
        if (ours.length > 0 && ours.length === value.items.length) {
            emptied++;
            removeLines(startOf(key), endOf(key));
        }
    }
    if (emptied > 0 && emptied === events.length) { removeLines(startOf(config.hooks!.key), endOf(config.hooks!.key)); }
    return applyEdits(text, edits);
}

function withOurs(text: string, command: string, eol: string): string {
    const entry = (indent: string): string =>
        `${indent}- command: '${command.replace(/'/g, "''")}'${eol}${indent}  timeout: ${TIMEOUT_SECONDS}${eol}`;
    const section = (indent: string, event: string): string => `${indent}${event}:${eol}${entry(`${indent}  `)}`;
    const names = Object.keys(HERMES_EVENTS);
    const config = parse(text);
    const events = eventsOf(config);
    if (!config.hooks) { return `${text}hooks:${eol}${names.map((name) => section('  ', name)).join('')}`; }

    const { key, value } = config.hooks;
    const keyEnd = endOf(key);
    if (events.length === 0) {
        const end = value && !isScalar(value) ? endOf(value) : keyEnd + 1;
        const after = lineAfter(text, end);
        return applyEdits(text, [
            { start: keyEnd, end, text: ':' },
            { start: after, end: after, text: names.map((name) => section('  ', name)).join('') },
        ]);
    }

    const firstKey = startOf(events[0].key);
    const indent = text.slice(lineStart(text, firstKey), firstKey);
    const edits: Edit[] = [];
    const missing: string[] = [];
    for (const name of names) {
        const event = events.find((pair) => pair.key.value === name);
        if (!event) { missing.push(name); continue; }
        if (isBlank(event.value)) {
            const end = event.value && !isScalar(event.value) ? endOf(event.value) : endOf(event.key) + 1;
            const after = lineAfter(text, end);
            edits.push({ start: endOf(event.key), end, text: ':' }, { start: after, end: after, text: entry(`${indent}  `) });
            continue;
        }
        if (!isSeq(event.value) || event.value.flow) { throw new Error(`hooks.${name} in config.yaml is not written as a list`); }
        const items = event.value.items as Node[];
        const dash = startOf(event.value);
        const after = lineAfter(text, endOf(items[items.length - 1]));
        edits.push({ start: after, end: after, text: entry(text.slice(lineStart(text, dash), dash)) });
    }
    const top = lineAfter(text, keyEnd);
    edits.push({ start: top, end: top, text: missing.map((name) => section(indent, name)).join('') });
    return applyEdits(text, edits);
}

/** The config text with our hooks running `command`, or without them when it is null. */
export function editHermesConfig(text: string, command: string | null): string {
    const config = parse(text);
    const commands = Object.keys(HERMES_EVENTS).map((name) => {
        const entries = eventsOf(config).find((pair) => pair.key.value === name)?.value;
        return isSeq(entries) ? entries.items.map((entry) => isMap(entry) ? entry.get('command') : null).filter(isOurs) : [];
    });
    if (commands.every((ours) => isDeepStrictEqual(ours, command === null ? [] : [command]))) { return text; }

    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const clean = withoutOurs(text === '' || text.endsWith('\n') ? text : text + eol);
    const result = command === null ? clean : withOurs(clean, command, eol);
    verify(text, config.doc.toJS() as Record<string, unknown> | null, result, command);
    return result;
}

const comments = (text: string): string[] => text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith('#'));

/** Refuse to write anything that is not exactly the original plus or minus our hooks. */
function verify(text: string, original: Record<string, unknown> | null, result: string, command: string | null): void {
    const strip = (config: Record<string, unknown> | null): Record<string, unknown> => {
        const hooks = Object.entries((config?.hooks ?? {}) as Record<string, unknown>)
            .map(([event, entries]) => [event, Array.isArray(entries) ? entries.filter((entry) => !isOurs(entry?.command)) : entries] as const)
            .filter(([, entries]) => entries !== null && !(Array.isArray(entries) && entries.length === 0));
        return { ...config, hooks: Object.fromEntries(hooks) };
    };
    const { doc } = parse(result);
    const edited = (doc.toJS() ?? {}) as Record<string, unknown>;
    const registered = Object.keys(HERMES_EVENTS).every((event) =>
        ((edited.hooks as Record<string, { command?: unknown }[]> | null)?.[event] ?? []).filter((entry) => isOurs(entry.command)).length === (command === null ? 0 : 1));
    if (!registered || !isDeepStrictEqual(strip(original), strip(edited)) || !isDeepStrictEqual(comments(text), comments(result))) {
        throw new Error('config.yaml could not be edited safely');
    }
}

export function hasHermesHooks(home: string): boolean {
    try { return /copilot-hooks[\\/]hermes-hook\.(sh|js)/.test(fs.readFileSync(configPath(home), 'utf8')); } catch { return false; }
}

/** Add (or with null, remove) our hooks in a profile's config.yaml, keeping a copy of the previous one. False when nothing changed. */
export function updateHermesConfig(home: string, command: string | null): boolean {
    const file = fs.realpathSync(configPath(home));
    const text = fs.readFileSync(file, 'utf8');
    const result = editHermesConfig(text, command);
    if (result === text) { return false; }
    const mode = fs.statSync(file).mode & 0o777; // the file may hold API keys
    writeFileAtomic(`${file}.ai-tracker-backup`, text, mode);
    writeFileAtomic(file, result, mode);
    return true;
}
