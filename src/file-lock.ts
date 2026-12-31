/**
 * Cross-process advisory lock on a path (exclusive create), used to serialize
 * read-modify-write of small JSON files between concurrent hook processes
 * (e.g. parallel sub-agents committing in different worktrees).
 *
 * It never blocks a commit for long: after LOCK_WAIT_MS the caller proceeds
 * without the lock. Locks left behind by crashed processes go stale after
 * LOCK_STALE_MS and are taken over race-free (see takeOverStaleLock).
 */
import { randomUUID } from 'crypto';
import * as fs from 'fs';

const LOCK_WAIT_MS = 3000;
const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_MS = 25;

function sleepSync(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** What identifies one particular lock file: inodes alone are reused by the filesystem. */
export interface LockId {
    ino: bigint;
    token: string;
}

export function readLockId(file: string): LockId | null {
    try {
        return { ino: fs.statSync(file, { bigint: true }).ino, token: fs.readFileSync(file, 'utf8') };
    } catch {
        return null;
    }
}

function sameLock(a: LockId | null, b: LockId): boolean {
    return a !== null && a.ino === b.ino && a.token === b.token;
}

/** Create the lock file exclusively; null if it already exists. Throws on other errors. */
function tryCreate(lockPath: string): LockId | null {
    let fd: number;
    try {
        fd = fs.openSync(lockPath, 'wx');
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') { return null; }
        throw e;
    }
    try {
        const token = `${process.pid}.${randomUUID()}`;
        fs.writeSync(fd, token);
        return { ino: fs.fstatSync(fd, { bigint: true }).ino, token };
    } finally {
        fs.closeSync(fd);
    }
}

/**
 * Remove the stale lock we inspected, without racing other processes doing the
 * same. The lock is first moved aside under a unique name (atomic, so only one
 * process gets it); it is discarded only if it is still that stale file.
 * If someone re-acquired the lock in between, the file we moved is their fresh
 * lock: it is put back (link never overwrites a newer lock) and nothing is removed.
 * Returns true when the stale lock was removed.
 */
export function takeOverStaleLock(lockPath: string, stale: LockId): boolean {
    const aside = `${lockPath}.${process.pid}.${randomUUID()}.stale`;
    try { fs.renameSync(lockPath, aside); } catch { return false; }
    if (sameLock(readLockId(aside), stale)) {
        try { fs.unlinkSync(aside); } catch { /* already gone */ }
        return true;
    }
    try { fs.linkSync(aside, lockPath); } catch { /* a newer lock already took the path */ }
    try { fs.unlinkSync(aside); } catch { /* already gone */ }
    return false;
}

/** Acquire the lock, or null after the bounded wait / on errors. */
function acquire(lockPath: string): LockId | null {
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
        let held: LockId | null;
        try { held = tryCreate(lockPath); } catch { return null; }
        if (held !== null) { return held; }
        const current = readLockId(lockPath);
        let mtimeMs: number;
        try { mtimeMs = fs.statSync(lockPath).mtimeMs; } catch { continue; } // released meanwhile
        if (current && Date.now() - mtimeMs > LOCK_STALE_MS && takeOverStaleLock(lockPath, current)) { continue; }
        if (Date.now() > deadline) { return null; }
        sleepSync(LOCK_RETRY_MS);
    }
}

/** Remove the lock only if it is still ours (never another holder's). */
function release(lockPath: string, held: LockId): void {
    if (sameLock(readLockId(lockPath), held)) {
        try { fs.unlinkSync(lockPath); } catch { /* already gone */ }
    }
}

/** Run fn holding the lock at lockPath (or unlocked after the bounded wait). */
export function withFileLock<T>(lockPath: string, fn: () => T): T {
    const held = acquire(lockPath);
    try {
        return fn();
    } finally {
        if (held !== null) { release(lockPath, held); }
    }
}
