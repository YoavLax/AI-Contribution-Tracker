/**
 * OmO Native (omo / senpi, a pi fork) extension: `export default function (pi)`.
 * Events: input, message_end, tool_execution_start/end, agent_settled, session_shutdown.
 * Payload shapes: test/fixtures/omo-*.jsonl (recorded from omo 5.1.62 / senpi 2026.11.5-1).
 */
import { createTracker, ensureGitHook, guard, logOnce, subagentTypeOf, type Log } from "./core.ts";

type Any = any;

export default function aiContributionTracker(pi: Any) {
    const log: Log = (m) => console.error(m);
    const t = createTracker({ host: "omo", cwd: pi?.cwd || process.cwd(), log });
    try { ensureGitHook(log); } catch (e) { logOnce(log, `git hook install failed: ${e instanceof Error ? e.message : String(e)}`); }

    // Each senpi session runs in its own process; a task child carries `spawnedBy` in
    // its session header (docs/session-format.md) and is opened as a "worker".
    function sid(ctx: Any): string {
        const id: string = ctx.sessionManager.getSessionId();
        if (!t.has(id)) {
            let header: Any = null;
            try { header = ctx.sessionManager.getHeader?.(); } catch { /* older host */ }
            const parentID = header?.spawnedBy?.parentSessionId ?? null;
            const isSubagent = Boolean(parentID) || pi?.sessionKind === "worker";
            // A child runs in OmO's task host, apart from its parent: it cannot see the category it was
            // spawned with, so it labels itself "task" and names the root agent, which is always "main".
            t.session(id, isSubagent ? { parentID, isSubagent, agent: "task", rootAgent: "main" } : { agent: "main" });
        }
        return id;
    }

    const toolArgs = new Map<string, Record<string, unknown>>();
    const on = (event: string, fn: (e: Any, ctx: Any) => unknown) => pi.on(event, guard(log, event, fn));

    on("input", (e, ctx) => {
        if (e.attribution && e.attribution !== "user") {return;} // extension/subagent/system-injected input
        t.prompt(sid(ctx), { model: ctx.model?.id });
    });
    on("message_end", (e, ctx) => {
        const m = e.message;
        if (m?.role !== "assistant") {return;}
        const u = m.usage;
        t.usage(sid(ctx), String(m.responseId ?? m.timestamp), m.model,
            u ? { input: u.input, output: u.output, reasoning: u.reasoning, cache: { read: u.cacheRead, write: u.cacheWrite } } : null);
    });
    // Args only arrive on start; resolve the repo on end, when a new file's directory exists.
    on("tool_execution_start", (e) => { toolArgs.set(e.toolCallId, e.args ?? {}); });
    on("tool_execution_end", (e, ctx) => {
        const args = toolArgs.get(e.toolCallId);
        toolArgs.delete(e.toolCallId);
        t.tool(sid(ctx), args, e.toolName === "task" ? subagentTypeOf(args, "subagent_type", "category") : undefined, ctx.cwd);
    });
    on("agent_settled", (_e, ctx) => t.idle(sid(ctx)));
    on("session_shutdown", (_e, ctx) => { const id = sid(ctx); t.idle(id); t.end(id); });
}
