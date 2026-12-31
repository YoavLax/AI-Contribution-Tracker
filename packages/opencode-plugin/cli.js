#!/usr/bin/env node
/**
 * AI Contribution Tracker — Standalone CLI Installer
 *
 * Installs the git prepare-commit-msg hook and registers the OpenCode plugin
 * without requiring VS Code. Works on macOS, Linux, and Windows.
 *
 * Usage:
 *   npx @rachel_rotenberg/ai-contribution-tracker init     # Install everything
 *   npx @rachel_rotenberg/ai-contribution-tracker status   # Show what's installed
 *   npx @rachel_rotenberg/ai-contribution-tracker remove   # Uninstall hooks + plugin
 */
"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const { execSync, execFileSync } = require("child_process");

// ─── Constants ──────────────────────────────────────────────
const PLUGIN_NAME = "@rachel_rotenberg/ai-contribution-tracker";
const HOOK_BEGIN = "# BEGIN ai-contribution-tracker-cli";
const HOOK_END = "# END ai-contribution-tracker-cli";
const PASSTHROUGH_SENTINEL = "# ai-contribution-tracker-cli passthrough";
const GIT_COMMON_ABS = [
    '_GIT_COMMON="$(git rev-parse --git-common-dir)"',
    // `C:/...` (Git for Windows) is absolute too.
    'case "$_GIT_COMMON" in /*|[A-Za-z]:*) ;; *) _GIT_COMMON="$(pwd)/$_GIT_COMMON" ;; esac',
].join("\n");

const GIT_LFS_RESOLVER = [
    'GITLFS="${GIT_LFS_PATH:-$(command -v git-lfs 2>/dev/null)}"',
    '[ -z "$GITLFS" ] && [ -x /opt/homebrew/bin/git-lfs ] && GITLFS=/opt/homebrew/bin/git-lfs',
    '[ -z "$GITLFS" ] && [ -x /usr/local/bin/git-lfs ] && GITLFS=/usr/local/bin/git-lfs',
    '[ -z "$GITLFS" ] && [ -x /usr/bin/git-lfs ] && GITLFS=/usr/bin/git-lfs',
].join("\n");

function buildHookDelegation(hookName) {
    return [
        GIT_COMMON_ABS,
        `LOCAL_HOOK="$_GIT_COMMON/hooks/${hookName}"`,
        'if [ -f "$LOCAL_HOOK" ] && [ -x "$LOCAL_HOOK" ]; then',
        '    "$LOCAL_HOOK" "$@" || exit $?',
        'fi',
    ].join("\n");
}

// ─── Logging helpers ────────────────────────────────────────
function ok(msg)   { console.log(`  \u2713 ${msg}`); }
function skip(msg) { console.log(`  - ${msg}`); }
function warn(msg) { console.log(`  ! ${msg}`); }
function fail(msg) { console.error(`  \u2717 ${msg}`); }

// ─── Git hook body (shell script, runs on all platforms via Git Bash) ───
// Stamps via prepare-commit-msg, NOT commit-msg: prepare-commit-msg is the only
// commit-time hook `git commit --no-verify` cannot skip, so AI attribution can't
// be silently bypassed. $2 is the commit source (merge/squash/message/template);
// skip merge/squash/amend flows so we never disturb generated commit messages.
const HOOK_BODY = [
    "# BEGIN ai-contribution-tracker-cli",
    'case "$2" in merge|squash|commit) exit 0 ;; esac',
    'IMPACT_FLAG=$(git rev-parse --git-path AI_IMPACT_PENDING)',
    'STATE_FILE=$(git rev-parse --git-path ai-tracker-state.json)',
    'if [ -f "$IMPACT_FLAG" ]; then',
    '    MARKER=$(cat "$IMPACT_FLAG")',
    '    if [ -z "$MARKER" ]; then MARKER="Impacted by AI"; fi',
    '    FIRST_LINE=$(head -n 1 "$IMPACT_FLAG")',
    '    if ! grep -qF "$FIRST_LINE" "$1"; then',
    '        if [ -s "$1" ] && [ "$(tail -c 1 "$1" | wc -l)" -eq 0 ]; then printf "\\n" >> "$1"; fi',
    '        echo "" >> "$1"',
    '        echo "$MARKER" >> "$1"',
    '    fi',
    '    rm "$IMPACT_FLAG"',
    'fi',
    'if [ -f "$STATE_FILE" ]; then rm "$STATE_FILE"; fi',
    "# END ai-contribution-tracker-cli",
].join("\n");

// ─── Git hook installation ──────────────────────────────────

/** Append our hook snippet to an existing prepare-commit-msg hook or create a new one. */
function appendOrCreateHook(hooksDir) {
    const hookPath = path.join(hooksDir, "prepare-commit-msg");
    const hookDelegation = buildHookDelegation("prepare-commit-msg");

    if (fs.existsSync(hookPath)) {
        let existing = fs.readFileSync(hookPath, "utf8").replace(/\r\n/g, "\n");
        if (existing.includes(HOOK_BEGIN)) {
            if (!existing.includes(hookDelegation.split("\n")[0])) {
                const lines = existing.split("\n");
                const firstLine = lines[0].replace(/\r$/, "");
                existing = firstLine + "\n" + hookDelegation + "\n" + lines.slice(1).map(l => l.replace(/\r$/, "")).join("\n");
                fs.writeFileSync(hookPath, existing);
                ok(`Added local hook delegation to: ${hookPath}`);
            } else {
                skip(`prepare-commit-msg hook already up to date: ${hookPath}`);
            }
            return;
        }
        if (existing.includes("AI_IMPACT_PENDING")) {
            skip(`prepare-commit-msg hook already handles AI tracking (installed by VS Code extension): ${hookPath}`);
            return;
        }
        fs.appendFileSync(hookPath, "\n" + HOOK_BODY + "\n");
        ok(`Appended AI tracker snippet to existing hook: ${hookPath}`);
    } else {
        const content = ("#!/bin/sh\n" + hookDelegation + "\n\n" + HOOK_BODY + "\n").replace(/\r\n/g, "\n");
        fs.writeFileSync(hookPath, content);
        ok(`Created prepare-commit-msg hook: ${hookPath}`);
    }

    // Make executable (no-op on Windows; Git for Windows handles this via Git Bash)
    try { fs.chmodSync(hookPath, "755"); } catch { /* Windows */ }
}

const PASSTHROUGH_HOOKS = [
    "pre-commit", "pre-push", "commit-msg",
    "post-commit", "post-merge", "pre-rebase", "post-checkout",
];

function ensurePassthroughHooks(hooksDir) {
    for (const hookName of PASSTHROUGH_HOOKS) {
        const hookPath = path.join(hooksDir, hookName);
        if (fs.existsSync(hookPath)) continue;

        const lines = ["#!/bin/sh", PASSTHROUGH_SENTINEL];
        if (hookName.startsWith("post-")) {
            lines.push(GIT_LFS_RESOLVER);
            lines.push(`[ -n "$GITLFS" ] && "$GITLFS" ${hookName} "$@"`);
            lines.push("");
        }
        lines.push(GIT_COMMON_ABS);
        lines.push(`LOCAL_HOOK="$_GIT_COMMON/hooks/${hookName}"`);
        lines.push('if [ -f "$LOCAL_HOOK" ] && [ -x "$LOCAL_HOOK" ]; then');
        lines.push('    "$LOCAL_HOOK" "$@" || exit $?');
        lines.push('fi');
        lines.push("");

        fs.writeFileSync(hookPath, lines.join("\n"));
        try { fs.chmodSync(hookPath, "755"); } catch { }
        ok(`Created passthrough hook: ${hookName}`);
    }
}

function removeManagedSnippetFromHook(hooksDir, hookName) {
    const hookFile = path.join(hooksDir, hookName);
    if (!fs.existsSync(hookFile)) return false;

    const content = fs.readFileSync(hookFile, "utf8");
    if (!content.includes(HOOK_BEGIN)) return false;

    const lines = content.split("\n");
    const filtered = [];
    let skipping = false;

    for (const line of lines) {
        if (line.includes(HOOK_BEGIN)) { skipping = true; continue; }
        if (line.includes(HOOK_END))   { skipping = false; continue; }
        if (!skipping) filtered.push(line);
    }

    const hookDelegation = buildHookDelegation(hookName);
    const remaining = filtered.join("\n")
        .replace(hookDelegation + "\n", "")
        .replace(hookDelegation, "")
        .trim();
    if (remaining === "#!/bin/sh" || remaining === "") {
        fs.unlinkSync(hookFile);
    } else {
        fs.writeFileSync(hookFile, remaining + "\n");
    }
    return true;
}


/** Install the global git prepare-commit-msg hook. */
function installGitHook() {
    console.log("\nGit prepare-commit-msg hook:");

    // Check if core.hooksPath is already set
    let existingPath = "";
    try {
        existingPath = execSync("git config --global core.hooksPath", {
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"],
        }).trim();
    } catch {
        // Not set — we'll create our own
    }

    if (existingPath) {
        fs.mkdirSync(existingPath, { recursive: true });
        removeManagedSnippetFromHook(existingPath, "commit-msg");
        appendOrCreateHook(existingPath);
        ensurePassthroughHooks(existingPath);
    } else {
        const hooksDir = path.join(os.homedir(), ".config", "ai-contribution-tracker", "git-hooks");
        fs.mkdirSync(hooksDir, { recursive: true });
        removeManagedSnippetFromHook(hooksDir, "commit-msg");
        appendOrCreateHook(hooksDir);
        ensurePassthroughHooks(hooksDir);

        try {
            const gitPath = hooksDir.replace(/\\/g, "/");
            execFileSync("git", ["config", "--global", "core.hooksPath", gitPath], {
                encoding: "utf8",
                stdio: ["pipe", "pipe", "pipe"],
            });
            ok(`Set git global core.hooksPath: ${gitPath}`);
        } catch (e) {
            fail(`Could not set core.hooksPath: ${e.message}`);
        }
    }
}

// ─── OpenCode plugin registration ───────────────────────────

/** Add the plugin to the "plugin" array in an opencode.json file. */
function addPluginToConfig(configDir) {
    try {
        fs.mkdirSync(configDir, { recursive: true });
        const configPath = path.join(configDir, "opencode.json");

        let config = {};
        if (fs.existsSync(configPath)) {
            try {
                config = JSON.parse(fs.readFileSync(configPath, "utf8"));
            } catch {
                // Malformed JSON — back up and start fresh
                fs.copyFileSync(configPath, configPath + ".bak");
                warn(`Backed up malformed ${configPath} to ${configPath}.bak`);
                config = {};
            }
        }

        let plugins = config.plugin;
        if (!Array.isArray(plugins)) {
            plugins = [];
        }

        // Check if already registered (plain string or [name, options] tuple)
        const alreadyRegistered = plugins.some(
            (p) => p && (typeof p === "string" ? p : Array.isArray(p) ? p[0] : null) === PLUGIN_NAME
        );

        if (alreadyRegistered) {
            skip(`Plugin already in: ${configPath}`);
            return;
        }

        plugins.push(PLUGIN_NAME);
        config.plugin = plugins;
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
        ok(`Added plugin to: ${configPath}`);
    } catch (e) {
        fail(`Could not update ${configDir}: ${e.message}`);
    }
}

function installOpenCodePlugin() {
    console.log("\nOpenCode plugin:");
    const configDir = path.join(os.homedir(), ".config", "opencode");
    addPluginToConfig(configDir);
}

// ─── Status check ───────────────────────────────────────────

function showStatus() {
    console.log("\nAI Contribution Tracker \u2014 Status\n");

    // Git hook
    let hooksPath = "";
    try {
        hooksPath = execSync("git config --global core.hooksPath", {
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"],
        }).trim();
    } catch { /* not set */ }

    if (hooksPath) {
        const hookFile = path.join(hooksPath, "prepare-commit-msg");
        if (fs.existsSync(hookFile) && fs.readFileSync(hookFile, "utf8").includes(HOOK_BEGIN)) {
            ok(`Git hook installed: ${hookFile}`);
        } else {
            warn(`core.hooksPath set to ${hooksPath} but no AI tracker snippet found`);
        }
    } else {
        warn("No global core.hooksPath set \u2014 git hook not installed");
    }

    // OpenCode plugin
    const configPath = path.join(os.homedir(), ".config", "opencode", "opencode.json");
    if (fs.existsSync(configPath)) {
        try {
            const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
            const plugins = Array.isArray(config.plugin) ? config.plugin : [];
            const found = plugins.some(
                (p) => p && (typeof p === "string" ? p : Array.isArray(p) ? p[0] : null) === PLUGIN_NAME
            );
            if (found) {
                ok(`OpenCode plugin registered: ${configPath}`);
            } else {
                warn(`opencode.json exists but plugin not in plugin array: ${configPath}`);
            }
        } catch {
            warn(`Could not parse: ${configPath}`);
        }
    } else {
        skip(`No opencode.json found at: ${configPath}`);
    }
}

// ─── Uninstall ──────────────────────────────────────────────

function removeGitHook() {
    console.log("\nGit prepare-commit-msg hook:");

    let hooksPath = "";
    try {
        hooksPath = execSync("git config --global core.hooksPath", {
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"],
        }).trim();
    } catch { /* not set */ }

    if (!hooksPath) {
        skip("No global core.hooksPath set \u2014 nothing to remove");
        return;
    }

    const removedPrepareCommitMsg = removeManagedSnippetFromHook(hooksPath, "prepare-commit-msg");
    const removedCommitMsg = removeManagedSnippetFromHook(hooksPath, "commit-msg");

    if (!removedPrepareCommitMsg && !removedCommitMsg) {
        skip("Neither prepare-commit-msg nor legacy commit-msg hook contains AI tracker CLI snippet");
        return;
    }

    if (removedPrepareCommitMsg) {
        ok(`Removed prepare-commit-msg hook snippet from: ${path.join(hooksPath, "prepare-commit-msg")}`);
    }
    if (removedCommitMsg) {
        ok(`Removed legacy commit-msg hook snippet from: ${path.join(hooksPath, "commit-msg")}`);
    }

    for (const hookName of PASSTHROUGH_HOOKS) {
        const p = path.join(hooksPath, hookName);
        if (fs.existsSync(p)) {
            const body = fs.readFileSync(p, "utf8");
                if (body.includes(PASSTHROUGH_SENTINEL)) {
                fs.unlinkSync(p);
                ok(`Removed passthrough hook: ${hookName}`);
            }
        }
    }

    const ourDefaultDir = path.join(os.homedir(), ".config", "ai-contribution-tracker", "git-hooks");
    const normalizedHooksPath = hooksPath.replace(/\\/g, "/");
    const normalizedOurDir = ourDefaultDir.replace(/\\/g, "/");
    if (normalizedHooksPath === normalizedOurDir) {
        try {
            execFileSync("git", ["config", "--global", "--unset", "core.hooksPath"], {
                encoding: "utf8",
                stdio: ["pipe", "pipe", "pipe"],
            });
            ok("Unset git global core.hooksPath");
        } catch { }
    }
}

function removeOpenCodePlugin() {
    console.log("\nOpenCode plugin:");

    const configPath = path.join(os.homedir(), ".config", "opencode", "opencode.json");
    if (!fs.existsSync(configPath)) {
        skip("No opencode.json found");
        return;
    }

    try {
        const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
        if (!Array.isArray(config.plugin)) {
            skip("No plugin array in opencode.json");
            return;
        }

        const before = config.plugin.length;
        config.plugin = config.plugin.filter(
            (p) => !p || (typeof p === "string" ? p : Array.isArray(p) ? p[0] : null) !== PLUGIN_NAME
        );

        if (config.plugin.length === before) {
            skip("Plugin was not registered");
            return;
        }

        fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
        ok(`Removed plugin from: ${configPath}`);
    } catch (e) {
        fail(`Could not update ${configPath}: ${e.message}`);
    }
}

// ─── Main ───────────────────────────────────────────────────

function printUsage() {
    console.log(`
AI Contribution Tracker \u2014 CLI Installer

Installs git hooks and OpenCode plugin without requiring VS Code.
Works on macOS, Linux, and Windows.

Usage:
  npx ${PLUGIN_NAME} init      Install git hook + register OpenCode plugin
  npx ${PLUGIN_NAME} status    Show installation status
  npx ${PLUGIN_NAME} remove    Uninstall git hook + unregister plugin
  npx ${PLUGIN_NAME} --help    Show this help message

What gets installed:
  1. Global git prepare-commit-msg hook (tags every AI-assisted commit)
  2. OpenCode plugin entry in ~/.config/opencode/opencode.json
`);
}

const command = process.argv[2];

switch (command) {
    case "init":
    case "install":
        console.log("\nAI Contribution Tracker \u2014 Installing...\n");
        console.log(`Platform: ${process.platform} (${os.arch()})`);
        installGitHook();
        installOpenCodePlugin();
        console.log("\nDone. All future AI-assisted commits will be tagged automatically.\n");
        break;

    case "status":
        showStatus();
        break;

    case "remove":
    case "uninstall":
        console.log("\nAI Contribution Tracker \u2014 Removing...");
        removeGitHook();
        removeOpenCodePlugin();
        console.log("\nDone.\n");
        break;

    case "--help":
    case "-h":
    case "help":
        printUsage();
        break;

    default:
        if (command) {
            console.error(`Unknown command: ${command}\n`);
        }
        printUsage();
        process.exit(command ? 1 : 0);
}
