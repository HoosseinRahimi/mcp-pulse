# MCP Pulse

**MCP Pulse** tracks real MCP server usage, ranks servers by **frecency** and **RAM/context-token cost**, lazy-spawns & auto-sleeps idle stdio processes, and safely disables rarely used servers so you reclaim RAM and LLM context space.

## Requirements

- **Node.js >= 22.13.0** (uses built-in `node:sqlite`, which only became available without the `--experimental-sqlite` flag in Node 22.13.0 — zero native C++ compilation required)

## Architecture

```mermaid
flowchart LR
    Client["MCP Client (Claude, Cursor, Antigravity, Claude Code)"] -->|"stdio JSON-RPC"| Proxy["mcp-pulse proxy"]
    Proxy -->|"cached initialize / tools/list (0 MB RAM)"| Client
    Proxy -->|"lazy spawn on tools/call + idle sleep"| Child["Real MCP Server (npx / uvx / node / python)"]
    Proxy -->|"usage events + process-tree RSS"| DB[("SQLite (~/.mcp-pulse/pulse.db)")]
    CLI["mcp-pulse CLI & Web Dashboard"] <--> DB
    CLI -->|"backups + disabled vault"| Configs["Client JSON Configs"]
```

## Key Features

- **Exact Usage Tracking:** Transparent stdio proxy counts `tools/call`, `resources/read`, and `prompts/get` invocations, latencies, errors, and per-tool breakdowns in SQLite.
- **Lazy-Spawn & Auto-Sleep:** Caches `initialize` and `tools/list` schemas so clients boot with **0 MB** spawned for idle servers; spawns on first tool call and automatically sleeps processes after inactivity (`--idle-timeout`).
- **Frecency + Cost Ranking:** Ranks servers using exponential time-decay frecency alongside **process-tree RAM** (including child processes spawned by `npx`/`uvx`) and estimated **context token footprint**.
- **Safe Auto-Optimizer (`--dry-run` by default):** Identifies dead/low-value servers, protects pinned servers (`pin`), backs up configs to `~/.mcp-pulse/backups/`, and uses a recoverable vault (`disabled-vault.json`) for clients that don't support `"disabled": true` (like Claude Desktop and Claude Code). Servers whose usage cannot be observed — remote transports, and stdio servers that were never wrapped — are never disabled automatically; the CLI reports them separately.
- **Profiles & Zombie Cleanup:** Save/switch server profiles (`profile save` / `apply`) and detect/kill orphaned MCP child processes (`ps` / `clean-zombies`).
- **Remote Servers Too:** `wrap` also works on HTTP/SSE servers by relaying stdio to their Streamable HTTP endpoint, so remote MCP servers become measurable (and optimizable) as well.
- **Project Scopes:** Besides global client configs, it discovers project-level servers (`./.mcp.json`, `./.cursor/mcp.json`) and the `projects` map inside `~/.claude.json`.
- **Self-Healing Wraps:** A wrapped entry keeps its original config under a `_mcpPulse` key, so deleting `~/.mcp-pulse` no longer breaks your client configs.
- **Lightweight Local Web Dashboard:** Served via `node:http` on `127.0.0.1` only when opened—no heavy Electron wrapper.

## Supported MCP Clients

| Client | Config Path | Disable Mechanism |
| --- | --- | --- |
| **Claude Desktop** | `%APPDATA%\Claude\claude_desktop_config.json` (Win) / `~/Library/Application Support/Claude/...` (macOS) | Vault move (removes entry cleanly, restores on enable) |
| **Cursor** | `~/.cursor/mcp.json` | `"disabled": true` flag |
| **Antigravity** | `~/.gemini/antigravity/mcp_config.json` | `"disabled": true` flag |
| **Claude Code** | `~/.claude.json` | Vault move (preserves all non-`mcpServers` keys) |
| **Windsurf** | `~/.codeium/windsurf/mcp_config.json` | `"disabled": true` flag |
| **Cline (VS Code)** | `.../saoudrizwan.claude-dev/settings/cline_mcp_settings.json` | `"disabled": true` flag |

## Installation & Quickstart

```bash
git clone https://github.com/HoosseinRahimi/mcp-pulse.git
cd mcp-pulse
npm install
npm run build
npm link   # optional: installs `mcp-pulse` globally
# or skip the clone entirely once a release is published: npx mcp-pulse scan

# 1. Discover your existing MCP servers
mcp-pulse scan

# 2. Wrap stdio servers so mcp-pulse can track calls & sleep idle processes
mcp-pulse wrap --all

# 3. View usage ranking, most-used server, and RAM/token footprint
mcp-pulse rank

# 4. Pin essential servers you never want auto-disabled
mcp-pulse pin cursor:github

# 5. Preview (dry-run) and apply RAM optimization
mcp-pulse optimize
mcp-pulse optimize --apply

# 6. Diagnose the setup (runtime, configs, stale proxies, broken wraps)
mcp-pulse doctor

# 7. Open the local web dashboard
mcp-pulse dashboard --open

# 8. Inspect or roll back config edits
mcp-pulse backups list
mcp-pulse restore <backup-file>
```

Every read-only report also speaks JSON (`--json` on `scan`, `rank`, `optimize`, `ps`, `doctor`,
`backups list`) so scripts and agents can consume it.

The dashboard binds to `127.0.0.1` and every request needs the per-session access token that the
command prints (it is part of the URL, e.g. `http://127.0.0.1:4747/?token=…`). Without the token the
API returns `401`, so a web page you happen to visit cannot mutate your MCP configs.

*(On Windows PowerShell, if execution policy blocks `npm.ps1`, use `npm.cmd` instead of `npm`.)*

## Agent Skill

This repository also ships a portable Agent Skill at [`skill/mcp-pulse/`](./skill/mcp-pulse/SKILL.md). Copy `skill/mcp-pulse/` into your agent's skills directory (for example `~/.gemini/config/skills/` or `.agents/skills/`) to let your AI assistant scan, rank, and optimize your MCP servers on request.

## Rollback & Safety

- Every config edit creates a timestamped backup in `~/.mcp-pulse/backups/`; the newest **50** backups are kept and older ones are pruned.
- Disabled servers for Claude Desktop / Claude Code are stored in `~/.mcp-pulse/disabled-vault.json` and restored cleanly by `mcp-pulse enable <serverId>`.
- Run `mcp-pulse unwrap --all` at any time to restore every client config back to its original command and arguments.
- `wrap` replaces the real `command`/`args`/`env` of a server with the proxy invocation. The original config is embedded in the entry under `_mcpPulse` **and** kept in `~/.mcp-pulse/pulse.db`, so a deleted database is recoverable with `mcp-pulse scan`.
- Usage history is pruned after **90 days** and raw RAM samples are capped per server, so the local database stays small.

## License

[MIT](./LICENSE)
