import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { getFlagPath, getStatePath, type TrackerState } from "../core.ts";

type Any = any;

/** Point HOME and the global git config at a temp dir: hook install must never touch the real ones. */
export function isolate(): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "act home "));
    const gitConfig = path.join(home, "gitconfig");
    fs.writeFileSync(gitConfig, "[user]\n\tname = Test\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
    Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: ":" });
    return home;
}

export function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

export function makeRepo(): { root: string; gitDir: string } {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "act-repo-")));
    git(root, "init", "-q");
    fs.writeFileSync(path.join(root, "README"), "base\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "init");
    return { root, gitDir: path.join(root, ".git") };
}

/** Recorded host payloads (test/fixtures/*.jsonl) with the scratch repo path swapped for `repo`. */
export function fixture(name: string, repo: string): Any[] {
    const text = fs.readFileSync(path.join(import.meta.dirname, "fixtures", name), "utf8");
    return text.split("\n").filter(Boolean).map(l => JSON.parse(l.replaceAll("__REPO__", repo)));
}

export function readState(gitDir: string): TrackerState { return JSON.parse(fs.readFileSync(getStatePath(gitDir), "utf8")); }
export function readFlag(gitDir: string): string | null {
    return fs.existsSync(getFlagPath(gitDir)) ? fs.readFileSync(getFlagPath(gitDir), "utf8") : null;
}

/** Feed a recorded OpenCode 1.x run to the v1 adapter. */
export async function replayV1(server: (i: Any) => Promise<Any>, lines: Any[], repo: string, sessions: Record<string, Any> = {}) {
    const logs: string[] = [];
    const hooks = await server({
        directory: repo, worktree: repo,
        client: {
            app: { log: async ({ body }: Any) => { logs.push(body.message); } },
            session: { get: async ({ path: p }: Any) => ({ data: sessions[p.id] ?? { id: p.id } }) },
        },
    });
    for (const l of lines) {
        if (l.kind === "event") {await hooks.event({ event: l.data });}
        else if (l.kind === "chat.message") {await hooks["chat.message"](l.data.input, l.data.output);}
        else if (l.kind === "tool.execute.after") {await hooks["tool.execute.after"](l.data.input, l.data.output);}
    }
    return { hooks, logs };
}

/** Feed a recorded OpenCode 2.x run to the v2 adapter, in recorded order. */
export async function replayV2(setup: (c: Any) => Any, lines: Any[], repo: string, sessions: Record<string, Any> = {}) {
    const queue: Any[] = [];
    const sig: { wake?: () => void; pulled?: () => void } = {};
    let done = false;
    let toolHook: ((h: Any) => Promise<void>) | null = null;
    async function* subscribe() {
        while (true) {
            sig.pulled?.();
            while (!queue.length && !done) {await new Promise<void>(r => { sig.wake = r; });}
            if (!queue.length) {return;}
            yield queue.shift();
        }
    }
    const cleanup = setup({
        location: { directory: repo },
        event: { subscribe },
        session: { get: async ({ sessionID }: Any) => sessions[sessionID] ?? { id: sessionID } },
        tool: { hook: async (_name: string, fn: Any) => { toolHook = fn; } },
    });
    await new Promise(r => setImmediate(r));
    for (const l of lines) {
        if (l.kind === "event") {
            // Resolves when the adapter asks for the next event, i.e. this one is fully handled.
            const handled = new Promise<void>(r => { sig.pulled = r; });
            queue.push(l.data);
            sig.wake?.();
            await Promise.race([handled, new Promise((_, rej) => setTimeout(() => rej(new Error("adapter stopped consuming events")), 5000).unref())]);
        } else if (l.kind === "tool.execute.after") {await toolHook!(l.data);}
    }
    done = true;
    sig.wake?.();
    await cleanup?.();
}

/** Feed a recorded omo run to the senpi extension. */
export async function replaySenpi(ext: (pi: Any) => void, lines: Any[], opts: { sessionKind?: string; header?: Any } = {}) {
    const handlers = new Map<string, Any[]>();
    ext({ cwd: lines.find(l => l.cwd)?.cwd, sessionKind: opts.sessionKind ?? "interactive", sessionContext: {},
        on: (ev: string, fn: Any) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]) });
    const header = opts.header ?? lines.find(l => l.kind === "header")?.data.header;
    for (const l of lines) {
        const ctx = { cwd: l.cwd, sessionManager: { getSessionId: () => l.sid, getHeader: () => header } };
        for (const fn of handlers.get(l.kind) ?? []) {await fn(l.data, ctx);}
    }
}
