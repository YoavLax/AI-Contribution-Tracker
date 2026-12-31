/**
 * OpenCode 1.x adapter: the `server` entry of the plugin module.
 * Hooks used: event (session.created/idle/status/deleted, message.updated),
 * chat.message, tool.execute.after. Payload shapes: test/fixtures/v1-*.jsonl.
 */
import { createTracker, ensureGitHook, guard, logOnce, markV1Active, subagentTypeOf, type Log } from "./core.ts";

// Kept loose on purpose: typed against @opencode-ai/plugin it would pin a host version.
type Any = any;

export async function server(input: Any) {
    markV1Active();
    const client = input?.client;
    const log: Log = (message) => {
        try { void client?.app?.log?.({ body: { service: "ai-contribution-tracker", level: "warn", message } })?.catch?.(() => {}); }
        catch { /* never throw */ }
        if (!client?.app?.log) {console.error(message);}
    };
    const t = createTracker({ host: "opencode", cwd: input?.worktree || input?.directory || process.cwd(), log });
    try { ensureGitHook(log); } catch (e) { logOnce(log, `git hook install failed: ${e instanceof Error ? e.message : String(e)}`); }

    // A session first seen mid-stream (plugin loaded after it was created, e.g. host
    // restart) is classified by asking the host, so a child is never counted as a root.
    const pending = new Map<string, Promise<void>>();
    function ensure(sid: string): Promise<void> {
        if (t.has(sid)) {return Promise.resolve();}
        let p = pending.get(sid);
        if (!p) {
            p = (async () => {
                let info: Any = null;
                try { const r = await client?.session?.get?.({ path: { id: sid } }); info = r?.data ?? r; } catch { /* unknown: treat as root */ }
                if (!t.has(sid)) {t.session(sid, { parentID: info?.parentID ?? null, agent: info?.agent });}
            })().finally(() => pending.delete(sid));
            pending.set(sid, p);
        }
        return p;
    }

    return {
        event: guard(log, "event", async ({ event }: Any) => {
            const p = event?.properties;
            const sid: string | undefined = p?.sessionID || p?.info?.sessionID || p?.info?.id;
            switch (event?.type) {
                case "session.created":
                    if (sid) {t.session(sid, { parentID: p.info?.parentID ?? null, agent: p.info?.agent });}
                    return;
                case "session.idle":
                    if (sid) {t.idle(sid);}
                    return;
                case "session.status":
                    if (sid && p.status?.type === "idle") {t.idle(sid);}
                    return;
                case "session.deleted":
                    if (sid) {t.end(sid);}
                    return;
                case "message.updated": {
                    const info = p?.info;
                    const msid = info?.sessionID;
                    if (!msid || info.role !== "assistant" || !info.finish) {return;}
                    await ensure(msid);
                    t.usage(msid, info.id, info.modelID, info.tokens ?? null);
                    return;
                }
            }
        }),
        // 1.19 sends agent/model only on output.message for the root session.
        "chat.message": guard(log, "chat.message", async (inp: Any, out: Any) => {
            await ensure(inp.sessionID);
            t.prompt(inp.sessionID, {
                agent: inp.agent ?? out?.message?.agent,
                model: inp.model?.modelID ?? out?.message?.model?.modelID,
            });
        }),
        "tool.execute.after": guard(log, "tool.execute.after", async (inp: Any) => {
            await ensure(inp.sessionID);
            t.tool(inp.sessionID, inp.args, inp.tool === "task" ? subagentTypeOf(inp.args, "subagent_type", "category") : undefined);
        }),
    };
}
