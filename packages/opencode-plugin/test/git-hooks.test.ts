// Installed hooks against real git: agent/human commit, amend, merge, rebase, no activity, worktree.
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { git, isolate, makeRepo } from "./helpers.ts";
import { createTracker, ensureGitHook, getFlagPath } from "../core.ts";

const home = isolate(); // contains a space: exercises quoting of core.hooksPath
ensureGitHook(() => {});
const hooksDir = git(home, "config", "--global", "core.hooksPath");
const msg = (cwd: string, ref = "HEAD") => git(cwd, "log", "-1", "--format=%B", ref);

function aiActivity(root: string, sid = "s") {
    const t = createTracker({ host: "opencode", cwd: root, log: () => {} });
    t.tool(sid, { filePath: path.join(root, "f") }, undefined);
    t.prompt(sid, { agent: "build", model: "m" });
    return t;
}

test("hooks dir with a space in HOME is configured and used", () => {
    assert.ok(hooksDir.includes(" "));
    assert.ok(fs.existsSync(path.join(hooksDir, "prepare-commit-msg")));
});

test("AI activity -> marker once; next plain commit -> no marker", () => {
    const { root } = makeRepo();
    aiActivity(root);
    fs.writeFileSync(path.join(root, "f"), "1");
    git(root, "add", "."); git(root, "commit", "-qm", "ai");
    assert.match(msg(root), /^ai\n\nImpacted by AI \(Agent mode: opencode\/build \| Model: m \| Prompts: 1\)\nCo-authored-by: OpenCode \(m, 1p\)/);
    fs.writeFileSync(path.join(root, "f"), "2");
    git(root, "commit", "-qam", "plain");
    assert.equal(msg(root), "plain");
});

test("--no-verify cannot skip the stamp", () => {
    const { root } = makeRepo();
    aiActivity(root);
    git(root, "commit", "-q", "--allow-empty", "--no-verify", "-m", "x");
    assert.match(msg(root), /Impacted by AI/);
});

test("amend: no new activity keeps one marker; new activity adds a marker for the new work only", () => {
    const { root } = makeRepo();
    aiActivity(root);
    git(root, "commit", "-q", "--allow-empty", "-m", "x");
    git(root, "commit", "-q", "--amend", "--no-edit", "--allow-empty");
    assert.equal(msg(root).match(/Impacted by AI/g)?.length, 1);
    const t = aiActivity(root, "s2");
    t.prompt("s2", { agent: "build", model: "m" });
    git(root, "commit", "-q", "--amend", "--no-edit", "--allow-empty");
    assert.deepEqual(msg(root).match(/Prompts: \d+/g), ["Prompts: 1", "Prompts: 2"]);
});

test("merge commit is not stamped; the flag waits for the next commit", () => {
    const { root, gitDir } = makeRepo();
    git(root, "checkout", "-qb", "side"); git(root, "commit", "-q", "--allow-empty", "-m", "side");
    git(root, "checkout", "-q", "main"); git(root, "commit", "-q", "--allow-empty", "-m", "main");
    aiActivity(root);
    git(root, "merge", "-q", "--no-ff", "-m", "merge side", "side");
    assert.doesNotMatch(msg(root), /Impacted by AI/);
    assert.ok(fs.existsSync(getFlagPath(gitDir)), "post-commit must not consume the flag on a merge... ");
});

test("rebase: replayed commits are not stamped and the pending flag survives", () => {
    const { root, gitDir } = makeRepo();
    git(root, "checkout", "-qb", "feat");
    git(root, "commit", "-q", "--allow-empty", "-m", "f1");
    git(root, "commit", "-q", "--allow-empty", "-m", "f2");
    git(root, "checkout", "-q", "main"); git(root, "commit", "-q", "--allow-empty", "-m", "m1");
    git(root, "checkout", "-q", "feat");
    aiActivity(root);
    git(root, "rebase", "-q", "main");
    assert.doesNotMatch(git(root, "log", "--format=%B", "main..feat"), /Impacted by AI/);
    assert.ok(fs.existsSync(getFlagPath(gitDir)));
    git(root, "commit", "-q", "--allow-empty", "-m", "after");
    assert.match(msg(root), /Impacted by AI/);
});

test("no AI activity -> no marker", () => {
    const { root } = makeRepo();
    git(root, "commit", "-q", "--allow-empty", "-m", "human");
    assert.equal(msg(root), "human");
});

test("commit in a worktree is stamped from the worktree's flag only", () => {
    const { root } = makeRepo();
    const wt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "act-wt-")), "wt");
    git(root, "worktree", "add", "-q", wt);
    aiActivity(wt);
    git(root, "commit", "-q", "--allow-empty", "-m", "main repo");
    assert.equal(msg(root), "main repo");
    git(wt, "commit", "-q", "--allow-empty", "-m", "in wt");
    assert.match(msg(wt), /Impacted by AI/);
});

test("repo-local prepare-commit-msg still runs (delegation)", () => {
    const { root, gitDir } = makeRepo();
    fs.writeFileSync(path.join(gitDir, "hooks", "prepare-commit-msg"), '#!/bin/sh\necho "Team-Trailer: yes" >> "$1"\n', { mode: 0o755 });
    aiActivity(root);
    git(root, "commit", "-q", "--allow-empty", "-m", "x");
    assert.match(msg(root), /Team-Trailer: yes\n\nImpacted by AI/);
});

test("re-running install is idempotent and upgrades a legacy post-commit block", () => {
    const pc = path.join(hooksDir, "post-commit");
    const legacy = [
        "# AI Contribution Tracker (opencode-plugin) — signal commit consumed AI state",
        'touch "$(git rev-parse --git-path AI_IMPACT_CONSUMED 2>/dev/null)" 2>/dev/null || true',
        'rm -f "$(git rev-parse --git-path AI_IMPACT_PENDING 2>/dev/null)" 2>/dev/null',
        'rm -f "$(git rev-parse --git-path ai-tracker-state.json 2>/dev/null)" 2>/dev/null',
    ].join("\n");
    fs.writeFileSync(pc, `#!/bin/sh\necho user-hook\n\n${legacy}\n`);
    ensureGitHook(() => {});
    const once = fs.readFileSync(pc, "utf8");
    ensureGitHook(() => {});
    assert.equal(fs.readFileSync(pc, "utf8"), once);
    assert.equal(once.match(/signal commit consumed/g)?.length, 1);
    assert.match(once, /echo user-hook/);
    assert.match(once, /rebase-merge/);
});
