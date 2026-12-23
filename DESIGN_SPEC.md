# Euler — Architecture & Visual Design Spec

## 1. Product Direction & Anti-AI-Slop Visual Principles

Euler is a standalone **Electron** desktop workbench powered by local **Pi Coding Agent (`v1.9.0`)**, built for portable zero-C:-pollution installation.

### Expert mode and shared interaction rules

V5 keeps the business task count independent of integration, final repair, final review and application. Show the title, state, accepted count and elapsed time in one header. Use a flat list by default and a shared path letter and colour in both views. The graph uses measured labels, viewport-aware fitting, directional keyboard navigation, a single selected task and floating controls. Preserve the user’s view per session and run. Keep plan limits, timestamps, dispatch metrics and fingerprints in the secondary details view. Preserve actionable pauses even when the task list is folded.

Use the session, run, path, task, role, attempt, agent and execution identifiers together for exact navigation. The right rail shows the selected execution, with an accessible disclosure for its process. A review displays its persisted program verdict, required checks and unresolved issues. A high score alone never warrants a pass. Raw evidence is opt-in plain text, retrieved by identifier through the main process. Unavailable evidence and unlocatable historical rounds have explicit states.

V3 keeps one card per approved run. A pause exposes the reason, responsible party, available evidence and one primary recovery action. Only a confirmed implementation defect exposes code repair. Model changes and command records belong in details. Reply fields and selection dialogs are session-scoped. Keep a waiting card readable while independent paths continue, and focus it only on an explicit user action. Old plans stay read-only.

- Keep the composer’s `＋` menu and the session-level `专家模式` switch together. Use the same empty state, title and composer for all conversations. Keep plans near their initiating messages. Show a task list first and offer the dependency graph on demand.
- Never use `Sparkles`, magic wands, decorative stars or similar motifs to signal AI capabilities. Omit promotional slogans and ornamental AI, Expert or Pro badges. Preserve official model names, meaningful model tier settings, actionable icons and real status feedback. Run `npm test` to check the renderer for prohibited symbols.
- Use the 13/14/15px body hierarchy. Keep setting rows at least 64px high with 16px horizontal padding. Align controls to a common right edge and wrap only when necessary. Numeric values and units share a single border and focus ring. Keep the inner input borderless, including on focus.
- No breathing glows, infinite light sweeps or rainbow outlines. The one-time Euler curve may use layered color on the brand mark itself. Draw and fade it in the chat area over 1.06 seconds only on explicit activation. Suppress it for reduced motion, restored history, startup and session changes. Never capture input or add text to the transition.
- Respect independent reading positions in the conversation and agent preview. Upward scrolling pauses following, and new activity must preserve manual folding choices.

### Visual Craft Standards (Codex Desktop / Antigravity / Linear Calm Precision)
- **Default Light Gallery Surface + Full Dark Mode Toggle**:
  - Light (default): `#FFFFFF` primary canvas, `#F7F7F8` left sidebar & right workbench chrome, `#F2F3F5` subtle hover/control fills, `#E6E7EB` crisp 1px borders, `#111827` primary ink, `#4B5563` secondary ink, `#6B7280` muted metadata, `#2563EB` single restrained accent (interactive focus, send button, active state).
  - Dark: `#111214` primary canvas, `#16181C` sidebars, `#1F2228` elevated surfaces/popovers, `#2A2E37` 1px borders, `#F3F4F6` primary ink, `#9CA3AF` secondary ink, `#3B82F6` restrained accent.
  - Semantic status colors ONLY for genuine state indicators (green `#16A34A` completed/safe, amber `#D97706` running/warning/approval, red `#DC2626` error/destructive).
- **Strict Typography Discipline**:
  - Exactly 2 font families: system/geometric UI sans (`"Inter", "Segoe UI Variable", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`) + monospace (`"JetBrains Mono", "Cascadia Code", "Consolas", monospace`) exclusively for code, file paths, diffs, and terminal output.
  - Use `font-variant-numeric: tabular-nums` for token counts, percentages, costs, durations, and timestamps.
  - Strict 3-size hierarchy across the workspace body: `15px` (section/view headings), `14px` (chat prose, composer, primary items), `13px` (sidebar lists, toolbar controls, metadata, popovers — zero `< 12px` micro-text).
  - Sentence case labels (never `ALL CAPS` tracked eyebrows).
- **Zero Decorative AI Clutter**:
  - No neon glows, purple gradients, marketing hero banners, pre-heading eyebrows, fake `LIVE` badges, or nested card-in-card cages.
  - Group regions with crisp 1px hairlines, subtle surface shifts, and clean whitespace.
  - Explicit CSS transitions (`140ms–200ms cubic-bezier(0.22, 1, 0.36, 1)` on specific properties only, never `transition: all`, honoring `prefers-reduced-motion`).

---

## 2. Three-Pane Workbench Geometry

1. **Left Navigation Rail (`260px` default, collapsible/resizable `210px–340px`)**:
   - Top bar: App wordmark + `New Session` (`+`) primary compact action + `Add Workspace` (native folder dialog).
   - Search filter for conversations.
   - Grouped by **Workspace Directory** (collapsible directory headers with path tooltip, active indicator, quick `+` new session in that directory).
   - Each conversation row: auto-derived title, relative timestamp, hover actions (rename / fork / delete).
   - Bottom pinned navigation rail (separated by 1px hairline):
     - **Skills & Plugins** (opens dedicated management view or Settings tab)
     - **MCP Servers** (status dot + opens MCP config)
     - **Theme Toggle** (Light / Dark)
     - **Settings** (opens full-canvas Settings view replacing TUI CLI friction)

2. **Center Conversation Canvas (`flex: 1`, min `440px`)**:
   - Compact top bar (`44px`): Active workspace basename + Git branch indicator + Session title + right-pane toggle + quick Subagent Fleet indicator (only shown when subagents exist in current session, clicking opens right Subagent Preview).
   - Scrollable message stream (max content width `820px` centered):
     - **User messages**: Clean soft-tinted bubble right-aligned or structured turn header with attached files/images preview.
     - **Assistant turns**:
       - **Collapsible Thinking Chain (思维链)**: Compact hairline toggle (`Thinking · 2.4s` / streaming pulse dot while active), expands cleanly to soft-muted prose.
       - **Collapsible Tool Calls & Results**: Single-line summary header (tool icon, tool name, key target like path or command, duration, status dot), expands to arguments + formatted result / syntax-highlighted diff + copy button.
       - **Clickable Subagent Cards**: When `spawn_agent` / `send_agent` / `wait_agent` runs, renders an interactive Subagent Card showing role, runner (`in-process` / `codex-cli` / `claude-cli`), live status, latest activity line, tokens/turns, **Preview ->** jump button (opens Right Workbench Subagent Preview tab immediately), and direct **Stop** button when running.
       - **Interactive Approval Card (`常规` Permission Mode)**: Appears inline when a risky bash/powershell command, destructive mutation, out-of-workspace write, or mutating MCP tool needs approval — shows exact tool, target/command, risk reason, `Allow once`, `Allow for session`, and `Deny`.
       - **Markdown Output**: Clean prose (`14px`, line-height `1.65`), GitHub tables, fenced code blocks with language label + one-click Copy button.
   - **Bottom Composer Dock**:
     - Attachment strip above textarea (removable file/image pills).
     - Floating autocomplete popovers anchored above caret when typing:
       - `$` triggers **Skills & Plugins** autocomplete (shows name, description, source scope; selecting inserts `$skill-name `, transparently rewritten to `/skill:skill-name` before sending to Pi).
       - `/` triggers **Built-in & Extension Slash Commands** autocomplete (`/compact`, `/new`, `/reload`, `/tree`, `/agents`, `/agent-doctor`, `/agent-budget`, etc. + all registered extension commands & prompt templates).
     - Auto-expanding multi-line textarea (Enter sends, Shift+Enter newline, Esc cancels autocomplete or stops streaming on double press).
     - **Strict Left-to-Right Composer Toolbar Order**:
       1. `+` Upload button (native file/image picker + drag-and-drop onto composer)
       2. Quick Commands dropdown button (click to trigger common actions: Compact Context, Reload Extensions, Subagent Doctor, New Branch, Export Session, etc.)
       3. Model Selector popover (grouped by provider, shows model name + reasoning/thinking effort selector)
       4. Real-Time Context Window circular SVG ring (click opens detailed **Context Window & Usage Popover**)
       5. Permission Mode segmented/dropdown control (`Plan` · `常规` · `完全权限`)
       6. Primary Send button (blue circle `↑` / turns into crisp Stop square while streaming)

### Context Window Circular Ring & Popover (Exact Match to Reference)
- Compact `22px` SVG circular ring in the composer toolbar showing fill percentage (`0%–100%`), shifting from neutral charcoal to amber (`>= 80%`) to red (`>= 92%`).
- Clicking opens a crisp `300px` white/elevated popover anchored above the ring:
  - Header: `Context Window`
  - Summary row: **`{pct}% used`** (bold) on left, **`{usedFmt} of {limitFmt} tokens`** (muted, `tabular-nums`, default `512K`) on right.
  - Segmented horizontal progress bar (`6px` tall, rounded):
    - Dark slate segment: `Instructions and tools`
    - Medium gray segment: `Conversation`
    - Light gray track: `Free`
  - Breakdown rows (with matching 8px color dot + label + right-aligned `tabular-nums` value):
    - `Instructions and tools` (estimated from system prompt + active tool schemas)
    - `Conversation` (`totalTokens - instructionsAndTools`)
    - `Free` (`max(0, effectiveLimit - totalTokens)`)
  - Compact action link: `Compact now` when usage > 40%.
  - 1px hairline divider.
  - `Usage` section (with subtle refresh icon button):
    - If provider quota limits are available, displays limit rows with mini green circular rings.
    - Otherwise (standard API / relay keys where quota limits are unknown), displays clean session & provider usage breakdown:
      - Current Model & Provider
      - Session Input / Output / Cache Read tokens (`tabular-nums`)
      - Session Cost (`$0.XXXX`) + Subagents Fleet total tokens & cost.

3. **Right Workbench Pane (`420px` default, resizable `300px–680px`, collapsible)**:
   - Single compact tab strip (`40px` height):
     1. **Files**: Workspace directory tree (lazy-expanded, git status color dots, search filter, create/rename/delete/reveal in Explorer) + split or toggle **File Preview** (syntax-highlighted code, Markdown rendered preview, image preview, line numbers, open-in-editor).
     2. **Changes (Diff & Worktrees)**: Active workspace Git status (staged/unstaged files) + managed F-drive subagent Git worktrees list; clicking any file shows clean unified/side-by-side Diff with line numbers; worktree actions (inspect diff, open folder, cleanup worktree).
     3. **Tree (`/tree`)**: Visual conversation branch graph reading `session.sessionManager.getTree()`, highlighting active branch & leaf node, showing turn summaries, compaction checkpoints, and branch summaries; click any node to **Switch Branch** (`navigateTree`) or **Fork Here** (`runtime.fork`).
     4. **Subagent Preview** (auto-activated & focused when clicking any Subagent Card in center chat!):
        - Header strip: Subagent selector dropdown (switch between all session subagents), runner & role badge, live status dot, elapsed timer (`tabular-nums`, NO forced timeout!), token/cost readout, and prominent **Stop** button (cancels immediately via `hybrid-subagents:control` + kills full process tree).
        - Body: Mirrors the exact same rich visual components as the center conversation pane — **live streaming Thinking chain**, **collapsible Tool calls & streaming terminal output**, **live Markdown response stream**, **Supervisor Notes**, and quick toggle to view this subagent's **Worktree Diff** or **Artifact**.
        - Footer: Live **Steer / Follow-up** input bar allowing direct steering of running in-process subagents or resuming completed/external subagents without burning a parent LLM turn.

---

## 3. Full Visual Settings Page (Replacing TUI CLI Friction)

Accessible via left sidebar **Settings** button (opens as clean dedicated view over center+right with `Back to Chat` button):
1. **Models & Context**: Default provider/model, default thinking level, **Default Context Window (default `524,288` / `512K`)**, per-model `contextWindow` overrides (`models.json`), Auto-Compaction settings (`enabled`, `reserveTokens: 32768`, `keepRecentTokens: 20000`).
2. **Providers & Auth**: Inspect configured providers from `models-store.json` / `models.json` / `auth.json`, add/edit custom OpenAI-compatible or relay providers in `models.json`, reload models.
3. **Skills & Packages**: Browse all discovered skills (`$name`), prompt templates, and installed Pi packages (`DefaultPackageManager`); install/remove/toggle packages and reload runtime (`session.reload()`).
4. **MCP Servers**: View all registered MCP servers (global `<agentDir>/mcp.json` and project `.pi/mcp.json`), add/edit/remove stdio or HTTP servers, configure tool exposure (`direct` / `search`), reload MCP connections.
5. **Permissions & Subagents**: Configure default permission mode (`Plan` / `常规` / `完全权限`), inspect/edit subagent roles (`scout`, `planner`, `worker`, `reviewer`, `oracle`, `codex-cli`, `claude-cli`), adjust fleet budgets (`maxConcurrent`, `maxTotalTokens`, `maxTotalCostUsd`), run `/agent-doctor` health checks.
6. **Appearance & Storage**: Theme (`Light` default / `Dark`), font size scale, verified F: drive storage paths (`PI_CODING_AGENT_DIR`, `userData`, `cache`, `subagent-sessions`, `subagent-artifacts`, `worktrees`).

---

## 4. Architecture & IPC Contract

### Portable Storage Isolation
Before `app.whenReady()` in `src/main/index.ts`, `resolveRuntimePaths()` detects `install-root.json` (or `EULER_HOME` / legacy `PI_DESKTOP_HOME`) for portable self-contained installs — keeping `pi-runtime/`, `data/pi/`, `data/userData/`, `data/cache/`, `data/tmp/`, `data/npm-cache/`, and `data/worktrees/` inside the user's chosen `<INSTALL_DIR>`. In dev mode it respects `PI_CODING_AGENT_DIR` (falling back to `~/.pi/agent`) and loads `@earendil-works/pi-coding-agent` dynamically.

### Unified Subagent Streaming Protocol (`hybrid-subagents:event` & `hybrid-subagents:control`)
Shared via `createEventBus()` passed in `resourceLoaderOptions.eventBus`:
- `SubagentStreamEvent`:
  - `agent_spawned` (`record`)
  - `status` (`agentId`, `status`, `residency`, `turns`, `modelLabel`, `externalSessionId`, `worktreePath`, `worktreeBranch`, `error`)
  - `turn_start` (`agentId`, `turn`)
  - `thinking_delta` (`agentId`, `itemId`, `delta`)
  - `text_delta` (`agentId`, `itemId`, `delta`)
  - `tool_start` (`agentId`, `callId`, `toolName`, `args`)
  - `tool_output_delta` (`agentId`, `callId`, `delta`)
  - `tool_end` (`agentId`, `callId`, `toolName`, `result`, `isError`)
  - `usage` (`agentId`, `usage`)
  - `supervisor_note` (`agentId`, `note`)
  - `run_end` (`agentId`, `record`)
- `SubagentControlRequest` (`hybrid-subagents:control`):
  - `{ action: "list", reply }`
  - `{ action: "stop", agentId, cleanupWorktree?, reply }`
  - `{ action: "send", agentId, message, delivery?, reply }`
  - `{ action: "inspect", agentId, mode, reply }`
  - `{ action: "roles", cwd?, reply }`
  - `{ action: "budget", update?, reply }`
- Electron main (`subagent-bridge.ts`) keeps a per-agent structured replay buffer (thinking blocks, tool calls, text blocks, status) and coalesces high-frequency text/thinking/tool deltas every `33ms` before pushing to renderer via IPC.

### Timeout Policy for GUI Subagents
- External CLI runners (`codex_app_client.py`, `claude_runner.py`) support `--timeout 0` (unlimited duration) and `--stream-events` (line-buffered NDJSON).
- `external-cli.ts` spawns `python -u` directly (bypassing PowerShell buffering) with `PI_SUBAGENTS_EXTERNAL_TIMEOUT_SEC` defaulting to `0` when `EULER_GUI=1` (or legacy `PI_DESKTOP_GUI=1`) — no forced timeout; user stops manually in GUI, backed by graceful JSON-RPC `turn/interrupt` + `taskkill /T /F` + stdin EOF watchdog.
