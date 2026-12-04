---
name: mcp-pulse
description: >-
  Manage, rank, and optimize local MCP servers across Claude Desktop, Cursor,
  Antigravity, Claude Code, Windsurf, and Cline using the mcp-pulse CLI. Use
  when the user asks to discover installed MCP servers, find their most-used
  MCP server, measure MCP RAM or context-token usage, wrap stdio servers for
  lazy-spawning and idle auto-sleep, disable rarely used MCP servers to save
  RAM, clean orphaned MCP child processes, manage MCP server profiles, or
  launch the MCP Pulse web dashboard.
---

# MCP Pulse

Use this skill to inspect, rank, lazy-sleep, and optimize the user's local MCP servers via `mcp-pulse`.

## CLI Resolution

- If `mcp-pulse` is globally linked (`npm link`), invoke `mcp-pulse <command>`.
- Otherwise invoke `node dist/cli.js <command>` from the cloned `mcp-pulse` repository directory.
- If `dist/cli.js` is missing after source edits, build first with `npm run build` (or `npm.cmd run build` on Windows PowerShell if script execution policy blocks `npm.ps1`).

## Core Workflows

### 1. Discover & Rank MCP Servers
Read-only inspection of configured clients, call counts, frecency score, RAM, and context token footprint:
```bash
mcp-pulse scan
mcp-pulse rank
```
- `scan` discovers clients and prints the full ranked table plus the most-used server and potential RAM/token savings.
- `rank` (alias `status`) refreshes from client configs and prints the ranked table.

### 2. Enable Usage Tracking & Lazy-Sleep (Wrap)
To measure exact tool calls and enable cached-schema lazy-spawning (`0 MB` idle RAM) and automatic idle sleep:
1. Ask the user for confirmation before modifying their client config files (`wrap` rewrites stdio server entries to run through `mcp-pulse proxy --server-id <id>`, and remote HTTP/SSE entries to be relayed through it).
2. Run:
   ```bash
   mcp-pulse wrap --all
   ```
   Or target one client/server (`mcp-pulse wrap <serverId>` or `mcp-pulse wrap --all --client cursor`).
3. Remind the user to restart the affected AI client(s) so the wrapped proxy command takes effect.

### 3. Safe RAM & Context Optimization (Dry-Run First)
1. **Always preview first** (dry-run is the default and does not edit any configs):
   ```bash
   mcp-pulse optimize
   ```
   Optional tuning flags: `--inactive-days <n>`, `--min-frecency <n>`, `--keep-top <n>`, `--ram-budget <mb>`, `--max-active <n>`, `--client <client>`.
   Servers whose usage cannot be measured (remote transports, stdio servers that are not wrapped) are never proposed; wrap them first if you want them evaluated.
2. Show the user the candidate servers, reasons, and projected RAM/token savings. Ask if any critical servers should be protected first:
   ```bash
   mcp-pulse pin <serverId>
   ```
3. Only after explicit user confirmation, apply the changes:
   ```bash
   mcp-pulse optimize --apply
   ```

### 4. Inspect Live Processes & Clean Zombies
- List running vs. sleeping proxied processes and full child process-tree RSS:
  ```bash
  mcp-pulse ps
  ```
- Kill orphaned MCP child processes left behind after a client crash and clear stale state rows:
  ```bash
  mcp-pulse clean-zombies
  ```

### 5. Profiles & Web Dashboard- Save/switch presets (confirm before applying a profile that disables servers):
  ```bash
  mcp-pulse profile save <name>
  mcp-pulse profile list
  mcp-pulse profile apply <name>
  ```
- Launch the lightweight local web dashboard (`127.0.0.1:4747`):
  ```bash
  mcp-pulse dashboard --open
  ```
  The printed URL contains a per-session access token; open it exactly as printed (the API rejects requests without it).

## Safety & Rollback Guardrails

- **Never mutate real client MCP configs** (`wrap`, `unwrap`, `enable`, `disable`, `optimize --apply`, `profile apply`) without explicit user approval.
- Start with `mcp-pulse doctor` when something looks wrong: it checks the Node version, the state directory, client configs, broken wraps and stale proxy processes (`--json` for a machine-readable report).
- For isolated testing or demos, always pass temporary `MCP_PULSE_HOME` and `MCP_PULSE_CLIENTS_JSON` environment variables.
- Every config modification creates a timestamped backup in `~/.mcp-pulse/backups/` (newest 50 kept); `mcp-pulse backups list` and `mcp-pulse restore <file>` inspect and roll them back.
- Servers disabled on clients without a native `"disabled": true` flag (Claude Desktop, Claude Code) are preserved in `~/.mcp-pulse/disabled-vault.json` and restored cleanly with `mcp-pulse enable <serverId>`.
- To undo all proxy wrappers at any time, run `mcp-pulse unwrap --all`.

## Detailed Reference

See [cli-reference.md](./references/cli-reference.md) for all CLI commands, client config paths, disable mechanisms, and ranking formulas.
