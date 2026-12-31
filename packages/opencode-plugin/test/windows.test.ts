// Windows inputs on any OS: path.win32 for every path the code derives, CRLF, `C:/` from git, sh hooks.
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { isolate } from "./helpers.ts";
import { ensurePrepareCommitMsgHook, ensurePassthroughHooks, gitConfigPath, parseGitFile, repoSearchDir } from "../core.ts";

isolate();
const w = path.win32;

test("worktree .git file: drive letters, backslashes, CRLF, BOM, relative", () => {
    assert.equal(parseGitFile("gitdir: C:/Users/A B/repo/.git/worktrees/wt\r\n", "C:\\Users\\A B\\wt", w), "C:\\Users\\A B\\repo\\.git\\worktrees\\wt");
    assert.equal(parseGitFile("\uFEFFgitdir: D:\\r\\.git\\worktrees\\x\r\n", "C:\\x", w), "D:\\r\\.git\\worktrees\\x");
    assert.equal(parseGitFile("gitdir: ../repo/.git/worktrees/wt\r\n", "C:\\work\\wt", w), "C:\\work\\repo\\.git\\worktrees\\wt");
    assert.equal(parseGitFile("not a gitdir\r\n", "C:\\x", w), null);
});

test("tool path -> repo search dir with Windows paths", () => {
    assert.equal(repoSearchDir("C:\\repo\\src\\a.ts", false, "D:\\other", w), "C:\\repo\\src");
    assert.equal(repoSearchDir("src/a.ts", false, "C:\\Users\\A B\\repo", w), "C:\\Users\\A B\\repo\\src");
    assert.equal(repoSearchDir("C:/repo/sub", true, "D:\\", w), "C:\\repo\\sub");
    assert.equal(repoSearchDir("\\\\server\\share\\repo\\a.ts", false, "C:\\", w), "\\\\server\\share\\repo");
});

test("core.hooksPath is written with forward slashes", () => {
    assert.equal(gitConfigPath("C:\\Users\\A B\\.config\\ai-contribution-tracker\\git-hooks"), "C:/Users/A B/.config/ai-contribution-tracker/git-hooks");
});

function delegationTarget(hookText: string, gitCommon: string, cwd: string): string {
    // Run our real case statement under sh with a stubbed `git rev-parse` output.
    const line = hookText.split("\n").find(l => l.startsWith('case "$_GIT_COMMON"'))!;
    return execFileSync("sh", ["-c", `_GIT_COMMON='${gitCommon}'\n${line}\nprintf %s "$_GIT_COMMON"`], { cwd, encoding: "utf8" });
}

test("hooks treat git's C:/ output as absolute (repo-local hook delegation on Windows)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "act-hooks-"));
    ensurePrepareCommitMsgHook(dir);
    ensurePassthroughHooks(dir);
    for (const h of ["prepare-commit-msg", "pre-commit", "post-checkout"]) {
        const text = fs.readFileSync(path.join(dir, h), "utf8");
        assert.equal(delegationTarget(text, "C:/repo/.git", dir), "C:/repo/.git", h);
        assert.equal(delegationTarget(text, "/repo/.git", dir), "/repo/.git", h);
        assert.equal(delegationTarget(text, ".git", dir), `${fs.realpathSync(dir)}/.git`, h);
    }
});

test("existing passthrough stubs from older versions are upgraded in place", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "act-hooks-"));
    const old = '#!/bin/sh\n# ai-contribution-tracker-cli passthrough\n_GIT_COMMON="$(git rev-parse --git-common-dir)"\ncase "$_GIT_COMMON" in /*) ;; *) _GIT_COMMON="$(pwd)/$_GIT_COMMON" ;; esac\n';
    fs.writeFileSync(path.join(dir, "pre-push"), old);
    fs.writeFileSync(path.join(dir, "pre-commit"), "#!/bin/sh\necho mine\n");
    ensurePassthroughHooks(dir);
    assert.match(fs.readFileSync(path.join(dir, "pre-push"), "utf8"), /\[A-Za-z\]:\*/);
    assert.equal(fs.readFileSync(path.join(dir, "pre-commit"), "utf8"), "#!/bin/sh\necho mine\n", "user hooks untouched");
});

test("a CRLF prepare-commit-msg (edited on Windows) is rewritten as valid LF sh", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "act-hooks-"));
    fs.writeFileSync(path.join(dir, "prepare-commit-msg"), "#!/bin/sh\r\necho team\r\n");
    ensurePrepareCommitMsgHook(dir);
    const text = fs.readFileSync(path.join(dir, "prepare-commit-msg"), "utf8");
    assert.equal(text.includes("\r"), false);
    execFileSync("sh", ["-n", path.join(dir, "prepare-commit-msg")]);
});
