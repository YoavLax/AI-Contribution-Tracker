/** Lock serializing read-modify-write of shared JSON files between hook processes. */
import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LockId, readLockId, takeOverStaleLock, withFileLock } from "../file-lock";

suite("File lock", function () {
    this.timeout(20_000);

let root = "";

setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "aitrack-lock-"));
});

teardown(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

function lockId(file: string): LockId {
    const id = readLockId(file);
    assert.ok(id);
    return id;
}

function makeStale(file: string): void {
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(file, old, old);
}

function strays(dir: string): string[] {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".stale") || f.endsWith(".tmp"));
}

test("withFileLock runs the callback, returns its value and releases the lock", () => {
    const lock = path.join(root, "x.lock");
    const value = withFileLock(lock, () => {
        assert.strictEqual(fs.existsSync(lock), true);
        return 42;
    });
    assert.strictEqual(value, 42);
    assert.strictEqual(fs.existsSync(lock), false);
});

test("a stale lock is taken over promptly", () => {
    const lock = path.join(root, "x.lock");
    fs.writeFileSync(lock, "");
    makeStale(lock);
    const started = Date.now();
    withFileLock(lock, () => { assert.ok(lockId(lock).token); });
    assert.ok(Date.now() - started < 1000);
    assert.strictEqual(fs.existsSync(lock), false);
    assert.deepStrictEqual(strays(root), []);
});

test("takeover never removes a lock another process re-acquired meanwhile", () => {
    const lock = path.join(root, "x.lock");
    fs.writeFileSync(lock, "");
    const observedStale = { ...lockId(lock), token: "crashed" }; // same inode, reused by the filesystem
    const fresh = lockId(lock);

    assert.strictEqual(takeOverStaleLock(lock, observedStale), false);
    assert.strictEqual(fs.existsSync(lock), true);
    assert.deepStrictEqual(lockId(lock), fresh);
    assert.deepStrictEqual(strays(root), []);
});

test("takeover of the inspected stale lock succeeds", () => {
    const lock = path.join(root, "x.lock");
    fs.writeFileSync(lock, "");
    assert.strictEqual(takeOverStaleLock(lock, lockId(lock)), true);
    assert.strictEqual(fs.existsSync(lock), false);
    assert.deepStrictEqual(strays(root), []);
});

test("a fresh lock held by someone else: bounded wait, proceed unlocked, never delete it", () => {
    const lock = path.join(root, "x.lock");
    fs.writeFileSync(lock, "");
    const theirs = lockId(lock);
    const started = Date.now();
    let ran = false;
    withFileLock(lock, () => { ran = true; });
    const waited = Date.now() - started;
    assert.strictEqual(ran, true);
    assert.ok(waited >= 2500);
    assert.ok(waited < 6000);
    assert.deepStrictEqual(lockId(lock), theirs);
});

test("release only removes the lock it holds", () => {
    const lock = path.join(root, "x.lock");
    withFileLock(lock, () => {
        // Someone (wrongly) replaced our lock while we held it.
        fs.unlinkSync(lock);
        fs.writeFileSync(lock, "");
    });
    assert.strictEqual(fs.existsSync(lock), true);
});

});
