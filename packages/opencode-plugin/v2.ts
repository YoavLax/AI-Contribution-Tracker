/**
 * OpenCode 2.x adapter: the `setup` entry of the plugin module.
 * Events (ctx.event.subscribe): session.created, session.inbox.enqueued,
 * session.step.started/ended, session.execution.succeeded|failed|interrupted,
 * session.idle, session.deleted. Tools: ctx.tool.hook("execute.after").
 * Payload shapes: test/fixtures/v2-*.jsonl (recorded from OpenCode 2.2.5).
 *
 * No runtime import of @opencode/plugin: the 2.x host refuses plugin-local copies of it.
 */
import { createTracker, ensureGitHook, guard, isV1Active, logOnce, subagentTypeOf, type Log } from "./core.ts";

type Any = any;

const V2_CLAIMS = Symbol.for("ai-contribution-tracker.v2-locations");
const TURN_END = new Set(["session.idle", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]);

// OpenCode 1.19 also calls `setup` (with a partial context: no event/session/tool/
// location) next to `server`. Only a full 2.x context activates tracking, and never
// while the 1.x adapter runs in this process - otherwise every event counts twice.
export function setup(ctx: Any) {
    if (typeof ctx?.event?.subscribe !== "function" || !ctx?.location || isV1Active()) {return;}
    const cwd: string = ctx.location.directory || process.cwd();
    // 2.x loads a package listed under both `plugin` and `plugins` twice (verified on 2.2.5).
    const claims = ((globalThis as Record<symbol, Set<string>>)[V2_CLAIMS] ??= new Set());
    if (claims.has(cwd)) {return;}
    claims.add(cwd);
    const log: Log = (m) => console.error(m);
    const t = createTracker({ host: "opencode", cwd, log });
    try { ensureGitHook(log); } catch (e) { logOnce(log, `git hook install failed: ${e instanceof Error ? e.message : String(e)}`); }

    // The root session's session.created is emitted before plugins subscribe, so any
    // unknown session is classified by asking the host before it is counted.
    const pending = new Map<string, Promise<void>>();
    function ensure(sid: string): Promise<void> {
        if (t.has(sid)) {return Promise.resolve();}
        let p = pending.get(sid);
        if (!p) {
            p = (async () => {
                let info: Any = null;
                try { const r = await ctx.session?.get?.({ sessionID: sid }); info = r?.data ?? r?.info ?? r; } catch { /* unknown: treat as root */ }
                if (!t.has(sid)) {t.session(sid, { parentID: info?.parentID ?? null, agent: info?.agent });}
            })().finally(() => pending.delete(sid));
            pending.set(sid, p);
        }
        return p;
    }

    const stepModel = new Map<string, string>(); // assistantMessageID -> model id
    const handle = guard(log, "event", async (e: Any) => {
        const d = e?.data;
        const sid: string | undefined = d?.sessionID;
        if (!sid || isV1Active()) {return;}
        switch (e.type) {
            case "session.created":
                t.session(sid, { parentID: d.parentID ?? null, agent: d.agent });
                return;
            case "session.inbox.enqueued":
                if (d.item?.type !== "user") {return;}
                await ensure(sid);
                t.prompt(sid, {});
                return;
            case "session.step.started":
                await ensure(sid);
                if (d.model?.id) {stepModel.set(d.assistantMessageID, d.model.id);}
                if (d.agent) {t.agent(sid, d.agent);}
                return;
            case "session.step.ended":
                await ensure(sid);
                t.usage(sid, d.assistantMessageID, stepModel.get(d.assistantMessageID), d.tokens ?? null);
                stepModel.delete(d.assistantMessageID);
                return;
            case "session.deleted":
                t.end(sid);
                return;
            default:
                if (TURN_END.has(e.type)) {t.idle(sid);}
        }
    });

    const controller = new AbortController();
    const loop = (async () => {
        for await (const e of ctx.event.subscribe({ signal: controller.signal })) {await handle(e);}
    })().catch((err) => {
        if (!controller.signal.aborted) {logOnce(log, `event subscription ended: ${err instanceof Error ? err.message : String(err)}`);}
    });

    const onTool = guard(log, "tool.execute.after", async (h: Any) => {
        if (isV1Active()) {return;}
        await ensure(h.sessionID);
        const input = (h.input ?? {}) as Record<string, unknown>;
        t.tool(h.sessionID, input, h.tool === "subagent" || h.tool === "task" ? subagentTypeOf(input, "agent", "subagent_type", "category") : undefined);
    });
    try { void Promise.resolve(ctx.tool?.hook?.("execute.after", onTool)).catch((err: unknown) => logOnce(log, `tool hook registration failed: ${String(err)}`)); }
    catch (err) { logOnce(log, `tool hook registration failed: ${String(err)}`); }

    return async () => { claims.delete(cwd); controller.abort(); await loop; };
}
