/**
 * Bounded-memory, newest-first reading of append-only JSONL logs (Claude Code
 * transcripts, Copilot CLI events). Files are read backward in fixed-size chunks,
 * so memory is bounded by the chunk size plus the longest line, and a caller that
 * only needs a recent time window can stop as soon as entries get older than it.
 */
import * as fs from 'fs';

const READ_CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;

/** Visit the lines of a file from the last to the first; stops when visit returns false. */
export function forEachLineBackward(file: string, visit: (line: string) => boolean): void {
    let fd: number;
    try { fd = fs.openSync(file, 'r'); } catch { return; }
    try {
        let pos = fs.fstatSync(fd).size;
        let carry = Buffer.alloc(0); // start of a line whose beginning is in an earlier chunk
        while (pos > 0) {
            const size = Math.min(READ_CHUNK_BYTES, pos);
            pos -= size;
            const chunk = Buffer.alloc(size);
            fs.readSync(fd, chunk, 0, size, pos);
            const data = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
            let end = data.length;
            let nl = data.lastIndexOf(NEWLINE, end - 1);
            while (nl !== -1) {
                if (nl + 1 < end && !visit(data.toString('utf8', nl + 1, end))) { return; }
                end = nl;
                nl = end > 0 ? data.lastIndexOf(NEWLINE, end - 1) : -1;
            }
            carry = data.subarray(0, end);
        }
        if (carry.length > 0) { visit(carry.toString('utf8')); }
    } catch {
        // unreadable mid-way: best effort, keep what was visited
    } finally {
        fs.closeSync(fd);
    }
}

function timestampMs(entry: Record<string, unknown>): number {
    return typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
}

/**
 * Parsed JSON objects of a JSONL file, newest first, for lines containing one of
 * `typeHints` (cheap prefilter before JSON.parse). With `stopBeforeMs`, the scan
 * ends at the first entry timestamped before it: append-only logs are
 * chronological, so the cost depends on the window, not on the file length.
 */
export function scanJsonlBackward(
    file: string,
    typeHints: readonly string[],
    stopBeforeMs: number | null,
    onEntry: (entry: Record<string, unknown>) => void,
): void {
    forEachLineBackward(file, (line) => {
        if (!typeHints.some((h) => line.includes(h))) { return true; }
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { return true; }
        if (!parsed || typeof parsed !== 'object') { return true; }
        const entry = parsed as Record<string, unknown>;
        if (stopBeforeMs !== null && timestampMs(entry) < stopBeforeMs) { return false; }
        onEntry(entry);
        return true;
    });
}
