# MCP Pulse

**MCP Pulse** tracks real MCP server usage, ranks servers by **frecency** and **RAM/context-token cost**, lazy-spawns & auto-sleeps idle stdio processes, and safely disables rarely used servers so you reclaim RAM and LLM context space.

## Requirements

- **Node.js >= 22.5.0** (uses built-in `node:sqlite` — zero native C++ compilation required)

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
- **Safe Auto-Optimizer (`--dry-run` by default):** Identifies dead/low-value servers, protects pinned servers (`pin`), backs up configs to `~/.mcp-pulse/backups/`, and uses a recoverable vault (`disabled-vault.json`) for clients that don't support `"disabled": true` (like Claude Desktop and Claude Code).
- **Profiles & Zombie Cleanup:** Save/switch server profiles (`profile save` / `apply`) and detect/kill orphaned MCP child processes (`ps` / `clean-zombies`).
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

# 6. Open the local web dashboard
mcp-pulse dashboard --open
```

*(On Windows PowerShell, if execution policy blocks `npm.ps1`, use `npm.cmd` instead of `npm`.)*

## Agent Skill

This repository also ships a portable Agent Skill at [`skill/mcp-pulse/`](./skill/mcp-pulse/SKILL.md). Copy `skill/mcp-pulse/` into your agent's skills directory (for example `~/.gemini/config/skills/` or `.agents/skills/`) to let your AI assistant scan, rank, and optimize your MCP servers on request.

## Rollback & Safety

- Every config edit creates a timestamped backup in `~/.mcp-pulse/backups/`.
- Disabled servers for Claude Desktop / Claude Code are stored in `~/.mcp-pulse/disabled-vault.json` and restored cleanly by `mcp-pulse enable <serverId>`.
- Run `mcp-pulse unwrap --all` at any time to restore every client config back to its original command and arguments.

## License

[MIT](./LICENSE)
