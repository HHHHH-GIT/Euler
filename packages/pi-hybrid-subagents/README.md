# Pi Hybrid Subagents

Bundled multi-engine subagent extension for **Pi Desktop** (`@earendil-works/pi-coding-agent` v1.9.0). Supports in-process Pi subagents plus optional external Codex CLI and Claude Code CLI runners with live streaming preview, weighted-token budget control, deny-first read-only shell protection, and Git delta watchdog.

## Highlights

- **Pure Weighted-Token Budget**: All 7 builtin roles default to `maxTurns: 0` (unlimited turns) and are governed by a weighted effective token budget (`input + cacheWrite + 0.1 * cacheRead + 4 * output`) with transient tail nudges (preserving KV prefix cache), 85% soft-handoff, 100% hard-pause, and a 200-turn infinite-loop safety cap only when both per-run and session budgets are unlimited.
- **Deny-First Read-Only Shell Policy (`shell-policy.ts`)**: Shared with Pi Desktop's `plan` and `regular` modes — blocks file mutations, output-to-file redirects, OS admin commands, mutating subcommands, and obfuscated wrappers while allowing normal non-mutating checks (`python --version`, `node -v`, `git diff`, `rg | head`, `tsc --noEmit`, etc.).
- **Read-Only & Post-Write Watchdogs**: Captures pre/post Git working-tree fingerprints for read-only subagents (flagging unexpected edits while ignoring pre-existing dirty files) and inspects write-mode diffs for sensitive edits or large deletions.
- **Cross-Session Subagent History**: Subagent timelines and metadata persist under `<agentDir>/subagent-artifacts/` so completed/paused subagents remain inspectable and resumable after restart.

## Storage Configuration

All paths resolve dynamically from `PI_DESKTOP_HOME` (portable/installed mode) or `PI_CODING_AGENT_DIR` (standard/dev mode):

| Item | Default Location | Override Env Var |
| --- | --- | --- |
| Subagent sessions | `<agentDir>/subagent-sessions/` | `PI_CODING_AGENT_DIR` |
| Subagent artifacts & timelines | `<agentDir>/subagent-artifacts/` | `PI_CODING_AGENT_DIR` |
| Git worktrees | `<PI_DESKTOP_HOME>/data/worktrees/` or `<agentDir>/worktrees/` | `PI_SUBAGENTS_WORKTREES_DIR` |
| External CLI state | `~/.codex` / `~/.claude` | `CODEX_HOME` / `CLAUDE_CONFIG_DIR` |

## Builtin Roles

`scout`, `planner`, `reviewer`, `oracle` (all `read-only` with `read, grep, find, ls, bash, powershell`), `worker` (`workspace-write`), `codex-cli`, and `claude-cli`. Custom roles in `<agentDir>/agents/` or trusted `<project>/.pi/agents/` override builtin roles by name.
