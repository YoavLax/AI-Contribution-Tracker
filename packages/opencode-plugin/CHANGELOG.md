# Changelog

## 1.1.0

### Added
- OpenCode 2.x support (`setup` entry next to the 1.x `server` entry, one default export).
- OmO Native (omo / senpi) support via `senpi.ts` and a `pi` package manifest.
- Package tests (`npm test`) driven by event payloads recorded from OpenCode 1.19.5, OpenCode 2.2.5 and omo 5.1.62.

### Fixed
- OpenCode 1.19: markers showed `Agent mode: opencode/session` and no `Model:` because 1.19 sends the agent and
  model only on `chat.message`'s output message. Both are read from there now.
- Usage reported before the agent's first file touch (including the first turn on OmO, whose assistant message
  ends before its tools run) was dropped while the prompts of that turn were counted. It is buffered like prompts.
- A usage snapshot that dipped and recovered was counted twice; each message/step now counts its highest value once.
- A torn read of `ai-tracker-state.json` during a concurrent write reset the repo's state. Writes are atomic
  (temp file + rename), and a corrupted file is logged once instead of silently discarded.
- After a commit, seeing `AI_IMPACT_CONSUMED` deleted state that another host had just written.
- Rebase: replayed commits could be stamped with, and consume, a pending marker. Both hook blocks now skip rebases.
- Windows: hook delegation treated `C:/...` from `git rev-parse` as relative, so repo-local hooks were skipped
  in worktrees. Hook files with CRLF are normalized; `core.hooksPath` is set without a shell.
- A session first seen mid-stream (host restart) is classified as main or subagent by asking the host.
- A subagent spawned before the agent touched any file (common on OmO, where the root often only delegates) was not
  counted. It is buffered like prompts. An unknown subagent type (`task`) gives way to a concrete one in the same commit.

### Changed
- Plugin `post-commit` block is now a managed block (upgraded in place on load).
- Requires OpenCode 1.18.29 or newer on 1.x (object plugin entries).
