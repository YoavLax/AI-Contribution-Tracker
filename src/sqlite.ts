/** Read-only access to the SQLite databases of agents, with the driver of whichever runtime this is. */

export interface ReadOnlyDb {
    all(sql: string, params: unknown[]): Array<Record<string, unknown>>;
    close(): void;
}

/** Node 22 prints an "experimental" warning on first load, which would end up in the agent's or user's terminal. */
function requireNodeSqlite(): typeof import('node:sqlite') {
    const emitWarning = process.emitWarning;
    process.emitWarning = () => undefined;
    try { return require('node:sqlite'); } finally { process.emitWarning = emitWarning; }
}

/**
 * Open a read-only SQLite handle, supporting both Bun (bun:sqlite, used by the
 * compiled binary) and Node 22+ (node:sqlite, used by the VS Code extension).
 * Uses runtime `require` (kept out of static bundler analysis via the `external`
 * config) so neither driver is eagerly resolved in the wrong runtime.
 */
export function openReadOnlyDb(dbPath: string): ReadOnlyDb | null {
    const g = globalThis as unknown as { Bun?: unknown };
    if (g.Bun) {
        try {
            const { Database } = require('bun:sqlite');
            const db = new Database(dbPath, { readonly: true });
            return {
                all: (sql, params) => db.query(sql).all(...params) as Array<Record<string, unknown>>,
                close: () => db.close(),
            };
        } catch {
            return null;
        }
    }
    try {
        // node:sqlite is built-in since Node 22 — no npm dependency needed
        const { DatabaseSync } = requireNodeSqlite();
        const db = new DatabaseSync(dbPath, { readOnly: true });
        return {
            all: (sql, params) => db.prepare(sql).all(...(params as Array<string | number | bigint | null | Uint8Array>)) as Array<Record<string, unknown>>,
            close: () => db.close(),
        };
    } catch {
        return null;
    }
}
