/**
 * Small helpers shared by the hook handler, the Claude session reader and the
 * ai-track CLI installer.
 */
import * as fs from 'fs';

const MAX_FIELD_LENGTH = 80;

/**
 * A value destined for one commit-footer field (agent type, source, model name):
 * printable ASCII only, so it can never contain a newline and start a new line
 * (e.g. inject a "Co-authored-by:" git trailer); trimmed and capped at 80 chars.
 */
export function sanitizeSingleLine(value: unknown): string {
    if (typeof value !== 'string') { return ''; }
    return value.replace(/[^\x20-\x7E]/g, '').trim().slice(0, MAX_FIELD_LENGTH).trim();
}

/** Order-preserving union of two string lists (no duplicates). */
export function unionStrings(a: readonly string[], b: readonly string[]): string[] {
    return [...new Set([...a, ...b])];
}

/** Write via a temp file + rename so concurrent readers never see a partial file. */
export function writeFileAtomic(file: string, data: string, mode?: number): void {
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
        fs.writeFileSync(tmp, data, { mode });
        fs.renameSync(tmp, file);
    } catch (error) {
        try { fs.unlinkSync(tmp); } catch { /* temp file never created */ }
        throw error;
    }
}
