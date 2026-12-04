# MCP Pulse CLI & Architecture Reference

## CLI Commands

Run with `mcp-pulse <command>` (or `node dist/cli.js <command>`):

| Command | Description | Key Options / Args |
| --- | --- | --- |
| `scan` | Discover MCP servers across supported client config files and show ranking | — |
| `rank` / `status` | Sync client configs and display ranked server table with RAM & token savings | — |
| `wrap [serverId]` | Wrap stdio server(s) with `mcp-pulse proxy` | `--all`, `--client <client>` |
| `unwrap [serverId]` | Restore original unwrapped command/args/env | `--all` |
| `enable <serverId>` | Re-enable a disabled server (removes `disabled` or restores from vault) | `<serverId>` (or unique `<serverName>`) |
| `disable <serverId>` | Disable a server to save RAM & context tokens | `<serverId>` (or unique `<serverName>`) |
| `pin <serverId>` | Protect a server from `optimize --apply` and profile deactivation | `<serverId>` |
| `unpin <serverId>` | Remove pin protection | `<serverId>` |
| `optimize` | Preview (dry-run by default) or apply disabling of idle/low-value servers. Servers whose usage cannot be observed (remote transports, unwrapped stdio servers) are never candidates and are reported as `unmeasuredCount` | `--apply`, `--inactive-days <n>`, `--min-frecency <n>`, `--keep-top <n>`, `--ram-budget <mb>`, `--max-active <n>`, `--client <client>` |
| `ps` | List active/sleeping proxy processes, PIDs, and process-tree RSS | — |
| `clean-zombies` | Terminate orphaned child processes whose proxy exited and clean stale rows | — |
| `profile list` | List saved server profiles | — |
| `profile save <name>` | Save currently enabled servers as a named profile | `--desc <text>` |
| `profile apply <name>` | Enable servers in `<name>` and disable unpinned others | — |
| `profile delete <name>` | Delete a saved profile | — |
| `dashboard` | Start local web UI on `127.0.0.1`; prints a URL containing the per-session access token that every request must send (`X-Pulse-Token` header or `?token=`) | `--port <port>` (default `4747`), `--open` |
| `doctor` | Check Node version, state directory, database, client configs, broken wraps and stale proxies | `--json` |
| `backups list` | List timestamped config backups (newest first) | `--json` |
| `restore <backup>` | Restore a client config from a backup (the current file is backed up first) | `<backup file name>` |
| `proxy` | Internal proxy spawned by wrapped client configs: spawns stdio servers, or relays remote ones over Streamable HTTP | `--server-id <id>`, `--idle-timeout <sec>`, `--no-lazy` |

Machine-readable output: `--json` is available on `scan`, `rank`/`status`, `optimize`, `ps`, `clean-zombies`, `doctor` and `backups list`.

## Supported Client Config Paths & Disable Behavior

| Client ID | Default Config Path | Disable Mechanism |
| --- | --- | --- |
| `claude-desktop` | Win: `%APPDATA%\Claude\claude_desktop_config.json`<br>macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`<br>Linux: `~/.config/Claude/claude_desktop_config.json` | Vault move (removes entry from `mcpServers` and saves to `disabled-vault.json`) |
| `cursor` | `~/.cursor/mcp.json` | Sets `"disabled": true` |
| `antigravity` | `~/.gemini/antigravity/mcp_config.json` | Sets `"disabled": true` |
| `claude-code` | `~/.claude.json` | Vault move (preserves all non-`mcpServers` top-level keys) |
| `windsurf` | `~/.codeium/windsurf/mcp_config.json` | Sets `"disabled": true` |
| `cline` | Win: `%APPDATA%\Code\User\globalStorage\saoudrizwan.claude-dev\settings\cline_mcp_settings.json`<br>(macOS/Linux equivalents) | Sets `"disabled": true` |

## Ranking & Optimization Scoring

- **Frecency Score (7-day half-life):**
  - `weight`: `tools/call` = `1.0`, `resources/read` = `0.7`, `prompts/get` = `0.7`; every other method (including `initialize` and `tools/list`) counts as `0`, because protocol traffic never reaches the model's context.
  - `score = sum(weight * 0.5 ^ (ageDays / 7))`
  - Only servers that are `wrapped` are measurable: an unwrapped stdio server and an unwrapped remote server report nothing, so `optimize` never proposes disabling them (`unmeasuredCount` in the preview).
- **RAM Measurement & Fallback Estimates:**
  - Live child process-tree RSS is sampled via `Win32_Process` (Windows) or `ps` (Unix).
  - When unmeasured, fallback estimates are: `remote` = `0 MB`, `docker` = `180 MB`, `npx`/`node`/`tsx`/`bun` = `95 MB`, `uvx`/`python`/`pipx` = `75 MB`, other stdio = `45 MB`.
- **Cost-Weighted Disable Score:**
  - `disableScore = (ramMb * 0.6 + (estimatedTokens / 1000) * 20) / (frecencyScore + 0.15)`
  - Higher `disableScore` means higher RAM/token savings relative to usage value.
- **Default Policy Settings (`pulse.db`):**
  - `inactiveDays`: `14`, `minFrecency`: `0.25`, `idleSleepSec`: `600`, `ramBudgetMb`: `1024`, `maxActiveServers`: `8`, `lazySpawn`: `true`, `charsPerToken`: `4`.
  - `idleSleepSec` and `lazySpawn` are the global defaults used by every proxy; a per-server `idle_timeout_sec` (null by default) overrides the timeout.
  - Token estimates count only tool names, descriptions and input schemas of the cached `tools/list` result, divided by `charsPerToken`.

## Local State Directory (`~/.mcp-pulse/` or `$MCP_PULSE_HOME`)

- `pulse.db`: SQLite database (`servers`, `usage_events`, `ram_samples`, `active_processes`, `profiles`, `settings`).
- `backups/`: Timestamped client config backups created before every write (newest 50 kept).
- `disabled-vault.json`: Preserved configs for servers removed from `claude-desktop` or `claude-code`.
- `logs/`: Per-server proxy diagnostics (proxy never writes logs to `stdout`).

Retention: usage events older than 90 days are pruned on every scan, and RAM samples are capped at the most recent 500 per server.

Wrapped entries additionally carry a `_mcpPulse.original` key inside the client config, so the real command is recoverable even if `pulse.db` is deleted (`mcp-pulse scan` rebuilds it, `mcp-pulse unwrap` restores it).

Project scopes are discovered too: `./.mcp.json`, `./.cursor/mcp.json`, and every project map inside `~/.claude.json`.
