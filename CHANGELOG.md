# Change Log

All notable changes to the "AI Contribution Tracker" extension will be documented in this file.
## [2.7.0] - 2027-01-01

### Added
- **Hermes Agent**: commits made by Hermes and its sub-agents are marked automatically, with prompts, models and tokens from Hermes's own database.
- **Optional Hermes hooks**: *AI Tracker: Enable Hermes Agent Hooks* also marks commits you make of Hermes's work. Hermes asks for your approval first. *AI Tracker: Remove Hermes Agent Hooks* undoes it.

### Fixed
- **Claude Code questions that end in another folder no longer mark your next commit**: when Claude changed to another folder during a turn that changed no files, the first repository stayed pending.

## [2.6.1] - 2026-12-31

### Fixed
- **Questions no longer mark your next commit**: an agent turn that changed no files (a question, a plan, a review) left a pending marker that ended up on the next commit made by hand. Applies to Copilot and Claude Code, also when the session runs in a folder above several repositories.
- **Git hooks written by early 2.4.0 builds are upgraded**: the repository's own `prepare-commit-msg` hook ran twice, and its other hooks were skipped in linked worktrees.

## [2.6.0] - 2026-12-31

### Fixed
- **Every commit of an agent turn is marked**: when an agent commits several times on one prompt, later commits no longer end up unmarked.
- **`git commit --no-verify` no longer skips the marker**: it is now added by `prepare-commit-msg`, which `--no-verify` does not disable. Previously the marker also moved to the next, unrelated commit.
- **Linked worktrees and workspaces with several repositories**: commits are marked in whichever worktree or repository the agent's work is committed, including Claude Code worktrees.
- **Rebase, fixup and amend**: `git rebase --autosquash` keeps the marker when AI work is folded into an unmarked commit, amending an unmarked commit adds it, and replayed commits never get a second one.
- **Husky 9 repositories**: Husky's generated hooks always exit early, so the tracker never ran there. The bridge now runs first, and is restored when Husky regenerates its hooks.
- **Claude Code sessions** are attributed from their own transcripts, so tokens are counted once across repositories and sub-agents are included. Input tokens now include cache reads, like for the other agents.
- **Rejected commits** (failing `commit-msg` hook, abandoned editor) keep their marker for the next attempt.
- **Trailers**: the marker goes above `Co-authored-by` and other trailers, so git and GitHub keep recognising them.
- Repo-local `commit-msg` hooks such as commitlint no longer see the marker.
- The repository's own `post-checkout`, `post-rewrite` and `pre-merge-commit` hooks run again.

## [2.5.0] - 2026-06-08

### Added
- **Local hook delegation**: the global `commit-msg` hook now delegates to the repo-local `commit-msg` hook (if present and executable) before running AI tracking logic, so project-level git hooks are no longer bypassed.
- **Passthrough hooks**: `init` now creates passthrough hooks (`pre-commit`, `pre-push`, `prepare-commit-msg`, `post-commit`, `post-merge`, `pre-rebase`) in the global hooks directory, each delegating to the corresponding repo-local hook. Existing user hooks are never overwritten.
- **Portable `--git-common-dir` resolution**: the delegation snippet resolves the git common dir to an absolute path, ensuring correctness in worktrees and repos with relative paths.

### Fixed
- **`remove` now cleans up passthrough hooks**: `npx ... remove` / `uninstall` deletes all passthrough hooks containing the CLI sentinel, while preserving user-owned hooks at the same paths.

## [2.4.0] - 2026-06-07

### Added
- **Claude Code support**: AI sessions from [Claude Code](https://claude.ai/code) are now tracked automatically. The hook handler reads Claude's per-turn JSONL transcripts (`~/.claude/projects/<cwd>/<sessionId>.jsonl`), extracting model names and per-model token totals (input, output, cache creation, cache read). Source normalization maps `startup` and `claude-vscode` → `claude` in commit markers.
- **Standalone CLI installer** (`npx @rachel_rotenberg/ai-contribution-tracker init`): installs the global git commit-msg hook and registers the OpenCode plugin without requiring VS Code. Supports `init`, `status`, and `remove` commands. Works on macOS, Linux, and Windows.
- **Dual-reader dispatch**: both the Copilot CLI transcript reader and the new Claude Code reader run at `Stop` and `CommitMsg` time. Their JSONL schemas are disjoint (`type:"assistant.message"` vs `type:"assistant"`) so no double-counting is possible.

### Fixed
- **gitDir re-resolution**: when a previously resolved git directory is deleted mid-session (e.g. temp repo cleanup), the plugin now re-resolves `gitDir` from the next file path tool call instead of silently dropping events.

## [2.3.0] - 2026-05-25

### Added
- **OpenCode plugin integration**: AI contributions made via [OpenCode](https://opencode.ai) sessions are now tracked automatically. The extension registers the `@rachel_rotenberg/ai-contribution-tracker` npm plugin in `~/.config/opencode/opencode.json` on activation — OpenCode installs it via Bun at startup.
- **Windows/WSL support for OpenCode**: On Windows, the extension detects the default WSL distro and writes the OpenCode config there as well, since OpenCode runs inside WSL.
- **OpenCode event tracking**: session lifecycle events (`session.created`, `chat.message`, `message.updated`, `tool.execute.after`, `session.idle`) are captured with per-model token breakdowns and sub-agent tracking.
- **PluginModule export format**: OpenCode plugin now exports the `{ id, server }` format required by OpenCode 1.15.x, preventing the `null.config` crash.

### Changed
- OpenCode plugin distribution switched from bundled file copy to npm package registration — simpler and works cross-platform without path translation issues.

## [2.2.0] - 2026-05-19

### Added
- **GitHub Copilot CLI support**: sessions from [GitHub Copilot CLI](https://github.com/features/copilot/cli) are now tracked automatically — no extra configuration needed. The hook handler detects CLI events (which arrive without a git repo context), buffers them in a pending state, and merges them into the correct repository at commit time.
- **CLI session transcript parsing**: model names and full per-model token breakdowns are read from `~/.copilot/session-state/<session_id>/events.jsonl`. Token data is sourced from the `session.shutdown` entry written when the CLI session ends.
- **Multi-session accumulation**: multiple Copilot agent sessions (VS Code or CLI) before a single commit are merged, with prompt counts and token totals summed across all sessions.
- **State reset lifecycle**: session state is cleanly reset after each commit, preventing data from bleeding into subsequent commits.

### Changed
- `CommitMsg` handler now refreshes the flag with full token data (including tokens already computed at `Stop` time) before the commit is finalized.

### Notes
- When committing during an active Copilot CLI session (before the session closes), the marker will include the model and prompt count but **not** token counts — those are only available after the session ends and `session.shutdown` is written to the transcript.

## [2.1.3] - 2026-05-11

### Fixed
- Mac: hook wrapper now resolves `NODE_BIN` at runtime by probing Homebrew, Volta, asdf, nvm, and system paths — eliminates `exec: node: not found` warning when VS Code launches without the user's full shell PATH
- Prompt count double-counting: `UserPromptSubmit` events without user-visible text (agentic tool-result continuations) are no longer counted
- Prompt count duplicated due to stale per-repo `.github/hooks/ai-commit-tracker.json` config; extension now auto-removes legacy per-repo hook configs on activation
## [2.1.1] - 2026-05-11

### Fixed
- Mac: resolve absolute `node` path at setup time so hooks work when VS Code launches without a full shell PATH (nvm, Homebrew, etc.)
- Prompt count double-counting: `UserPromptSubmit` events with no user-visible text (agentic tool-result continuations) are no longer counted
- Prompt count duplicated due to stale per-repo `.github/hooks/ai-commit-tracker.json` config; extension now auto-removes legacy per-repo hook configs on activation

## [2.1.0] - 2026-05-07

### Added
- Token tracking via OpenTelemetry (OTEL): query token counts at commit time if the session Stop event hasn't fired yet
- `Co-authored-by` trailer automatically added to commits that include AI contributions

### Changed
- Major refactor of `CopilotTracker` to focus on inline suggestions; agentic command handling removed
- Agentic AI detection now uses confidence-based scoring without command interception overhead

### Fixed
- Eagerly write `AI_IMPACT_PENDING` flag before the Stop event fires to prevent missed tagging
- Deduplicate subagent models that also appear in the main models list

## [1.0.0] - 2026-01-21

### Added
- Initial stable release
- Deterministic inline suggestion tracking (Tab, Ctrl+Right, Ctrl+Shift+Right)
- Confidence-based agentic AI detection system with 14 signals
- Configurable confidence threshold (50-100%)
- Automatic Git commit message tagging with "Impacted by AI" footer
- Support for inline suggestions, Agent Mode, and Chat apply interactions
- Custom git hooks integration with automatic installation
- Configuration setting:
  - `agenticConfidenceThreshold`: Adjust detection sensitivity (default: 70%)
- Privacy-focused: all processing happens locally
- Marker consolidation for mixed inline + agentic sessions

### Features
- Multi-signal confidence scoring system for agentic detection
- Background activity tracking
- Multi-file change detection
- Paste operation penalty to reduce false positives
- Session-based score preservation
- Support for custom Git hooks paths
