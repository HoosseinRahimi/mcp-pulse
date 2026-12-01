import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PulseDb } from './db.js';
import { getBackupsDir, getVaultPath } from './paths.js';
import type { ClientId, McpServerConfig, ServerRecord, TransportKind } from './types.js';

export interface ClientDefinition {
  id: ClientId;
  label: string;
  configPath: string;
  supportsDisabledFlag: boolean;
}

export interface ScanSummary {
  clientsFound: Array<{ id: ClientId; label: string; configPath: string; serverCount: number }>;
  servers: ServerRecord[];
}

interface DisabledVaultEntry {
  clientId: ClientId;
  serverName: string;
  configPath: string;
  rawConfig: McpServerConfig;
  disabledAt: number;
}

type DisabledVault = Record<string, DisabledVaultEntry>;

export function getDefaultCliEntryPath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const jsCandidate = path.resolve(thisDir, 'cli.js');
  if (fs.existsSync(jsCandidate)) {
    return jsCandidate;
  }
  const distCandidate = path.resolve(thisDir, '..', 'dist', 'cli.js');
  if (fs.existsSync(distCandidate)) {
    return distCandidate;
  }
  return jsCandidate;
}

export function getClientDefinitions(): ClientDefinition[] {
  const overrideRaw = process.env.MCP_PULSE_CLIENTS_JSON?.trim();
  const labels: Record<ClientId, { label: string; supportsDisabledFlag: boolean }> = {
    'claude-desktop': { label: 'Claude Desktop', supportsDisabledFlag: false },
    cursor: { label: 'Cursor', supportsDisabledFlag: true },
    antigravity: { label: 'Antigravity', supportsDisabledFlag: true },
    'claude-code': { label: 'Claude Code', supportsDisabledFlag: false },
    windsurf: { label: 'Windsurf', supportsDisabledFlag: true },
    cline: { label: 'Cline (VS Code)', supportsDisabledFlag: true },
  };

  if (overrideRaw) {
    const parsed = JSON.parse(overrideRaw) as Partial<Record<ClientId, string>>;
    const defs: ClientDefinition[] = [];
    for (const [id, configPath] of Object.entries(parsed)) {
      if (!configPath) continue;
      const clientId = id as ClientId;
      const meta = labels[clientId] ?? { label: id, supportsDisabledFlag: true };
      defs.push({
        id: clientId,
        label: meta.label,
        configPath,
        supportsDisabledFlag: meta.supportsDisabledFlag,
      });
    }
    return defs;
  }

  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');

  const claudeDesktopPath =
    process.platform === 'win32'
      ? path.join(appData, 'Claude', 'claude_desktop_config.json')
      : process.platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
        : path.join(home, '.config', 'Claude', 'claude_desktop_config.json');

  const clinePath =
    process.platform === 'win32'
      ? path.join(
          appData,
          'Code',
          'User',
          'globalStorage',
          'saoudrizwan.claude-dev',
          'settings',
          'cline_mcp_settings.json'
        )
      : process.platform === 'darwin'
        ? path.join(
            home,
            'Library',
            'Application Support',
            'Code',
            'User',
            'globalStorage',
            'saoudrizwan.claude-dev',
            'settings',
            'cline_mcp_settings.json'
          )
        : path.join(
            home,
            '.config',
            'Code',
            'User',
            'globalStorage',
            'saoudrizwan.claude-dev',
            'settings',
            'cline_mcp_settings.json'
          );

  return [
    {
      id: 'claude-desktop',
      label: labels['claude-desktop'].label,
      configPath: claudeDesktopPath,
      supportsDisabledFlag: false,
    },
    {
      id: 'cursor',
      label: labels.cursor.label,
      configPath: path.join(home, '.cursor', 'mcp.json'),
      supportsDisabledFlag: true,
    },
    {
      id: 'antigravity',
      label: labels.antigravity.label,
      configPath: path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
      supportsDisabledFlag: true,
    },
    {
      id: 'claude-code',
      label: labels['claude-code'].label,
      configPath: path.join(home, '.claude.json'),
      supportsDisabledFlag: false,
    },
    {
      id: 'windsurf',
      label: labels.windsurf.label,
      configPath: path.join(home, '.codeium', 'windsurf', 'mcp_config.json'),
      supportsDisabledFlag: true,
    },
    {
      id: 'cline',
      label: labels.cline.label,
      configPath: clinePath,
      supportsDisabledFlag: true,
    },
  ];
}

function getClientDefById(clientId: ClientId): ClientDefinition {
  const found = getClientDefinitions().find((d) => d.id === clientId);
  if (!found) {
    throw new Error(`Unknown or unconfigured client: ${clientId}`);
  }
  return found;
}

function readJsonFile(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

let backupSeq = 0;

export function writeConfigSafely(
  filePath: string,
  data: Record<string, unknown>,
  clientId: string
): string | null {
  let backupPath: string | null = null;
  if (fs.existsSync(filePath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = path.join(
      getBackupsDir(),
      `${clientId}-${stamp}-${process.pid}-${++backupSeq}.json`
    );
    fs.copyFileSync(filePath, backupPath);
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`
  );
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
  return backupPath;
}

function readVault(): DisabledVault {
  const vaultPath = getVaultPath();
  if (!fs.existsSync(vaultPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(vaultPath, 'utf8')) as DisabledVault;
  } catch {
    return {};
  }
}

function writeVault(vault: DisabledVault): void {
  const vaultPath = getVaultPath();
  fs.mkdirSync(path.dirname(vaultPath), { recursive: true });
  const tmpPath = `${vaultPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(vault, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, vaultPath);
}

export function isWrappedConfig(cfg: McpServerConfig): boolean {
  if (!Array.isArray(cfg.args)) return false;
  return cfg.args.includes('proxy') && cfg.args.includes('--server-id');
}

function detectTransport(cfg: McpServerConfig): TransportKind {
  if (typeof cfg.command === 'string' && cfg.command.trim().length > 0) {
    return 'stdio';
  }
  return 'remote';
}

function extractUrl(cfg: McpServerConfig): string | null {
  if (typeof cfg.url === 'string' && cfg.url) return cfg.url;
  if (typeof cfg.serverUrl === 'string' && cfg.serverUrl) return cfg.serverUrl;
  return null;
}

export function scanAllClients(db: PulseDb): ScanSummary {
  const defs = getClientDefinitions();
  const vault = readVault();
  const clientsFound: ScanSummary['clientsFound'] = [];
  const scannedClientIds = new Set<ClientId>();
  const activeIds = new Set<string>();

  for (const def of defs) {
    if (!fs.existsSync(def.configPath)) continue;

    let root: Record<string, unknown>;
    try {
      root = readJsonFile(def.configPath);
    } catch {
      continue;
    }

    scannedClientIds.add(def.id);
    const mcpServers =
      root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
        ? (root.mcpServers as Record<string, McpServerConfig>)
        : {};

    const names = Object.keys(mcpServers);
    clientsFound.push({
      id: def.id,
      label: def.label,
      configPath: def.configPath,
      serverCount: names.length,
    });

    for (const serverName of names) {
      const entry = mcpServers[serverName] ?? {};
      const id = `${def.id}:${serverName}`;
      activeIds.add(id);
      const wrapped = isWrappedConfig(entry);
      const existing = db.getServer(id);
      const enabled = entry.disabled !== true;

      if (wrapped && existing) {
        db.upsertServer({
          id,
          clientId: def.id,
          serverName,
          configPath: def.configPath,
          transport: existing.transport,
          command: existing.command,
          args: existing.args,
          env: existing.env,
          url: existing.url,
          rawConfig: existing.rawConfig,
          enabled,
          wrapped: true,
        });
      } else {
        const transport = detectTransport(entry);
        const cleanRaw: McpServerConfig = { ...entry };
        delete cleanRaw.disabled;

        db.upsertServer({
          id,
          clientId: def.id,
          serverName,
          configPath: def.configPath,
          transport,
          command: typeof entry.command === 'string' ? entry.command : null,
          args: Array.isArray(entry.args) ? entry.args.map(String) : [],
          env:
            entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)
              ? Object.fromEntries(
                  Object.entries(entry.env).map(([k, v]) => [k, String(v)])
                )
              : {},
          url: extractUrl(entry),
          rawConfig: cleanRaw,
          enabled,
          wrapped,
        });
      }
    }
  }

  // Ensure servers parked in the disabled vault remain tracked in DB
  for (const [id, vaultEntry] of Object.entries(vault)) {
    activeIds.add(id);
    const existing = db.getServer(id);
    if (!existing) {
      const cfg = vaultEntry.rawConfig;
      db.upsertServer({
        id,
        clientId: vaultEntry.clientId,
        serverName: vaultEntry.serverName,
        configPath: vaultEntry.configPath,
        transport: detectTransport(cfg),
        command: typeof cfg.command === 'string' ? cfg.command : null,
        args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
        env:
          cfg.env && typeof cfg.env === 'object'
            ? Object.fromEntries(Object.entries(cfg.env).map(([k, v]) => [k, String(v)]))
            : {},
        url: extractUrl(cfg),
        rawConfig: cfg,
        enabled: false,
        wrapped: false,
      });
    }
  }

  // Prune ghost servers removed manually from scanned client configs
  for (const existing of db.listServers()) {
    if (scannedClientIds.has(existing.clientId) && !activeIds.has(existing.id)) {
      db.deleteServer(existing.id);
    }
  }

  return {
    clientsFound,
    servers: db.listServers(),
  };
}

function buildWrappedEntry(
  serverId: string,
  cliEntryPath: string,
  disabled: boolean
): McpServerConfig {
  const entry: McpServerConfig = {
    command: process.execPath,
    args: [cliEntryPath, 'proxy', '--server-id', serverId],
  };
  if (process.env.MCP_PULSE_HOME?.trim()) {
    entry.env = { MCP_PULSE_HOME: process.env.MCP_PULSE_HOME.trim() };
  }
  if (disabled) {
    entry.disabled = true;
  }
  return entry;
}

export function wrapServer(
  db: PulseDb,
  serverId: string,
  cliEntryPath: string = getDefaultCliEntryPath()
): { wrapped: boolean; reason?: string } {
  const server = db.getServer(serverId);
  if (!server) {
    throw new Error(`Server not found: ${serverId}`);
  }
  if (server.transport !== 'stdio' || !server.command) {
    return { wrapped: false, reason: 'Only stdio servers can be wrapped' };
  }

  const root = readJsonFile(server.configPath);
  const mcpServers =
    root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
      ? ({ ...(root.mcpServers as Record<string, McpServerConfig>) } as Record<
          string,
          McpServerConfig
        >)
      : {};

  const currentEntry = mcpServers[server.serverName];
  if (currentEntry) {
    if (isWrappedConfig(currentEntry)) {
      db.setServerFlags(serverId, { wrapped: true });
      return { wrapped: true, reason: 'Already wrapped' };
    }
    // Refresh clean raw config before wrapping
    const cleanRaw = { ...currentEntry };
    delete cleanRaw.disabled;
    db.upsertServer({
      id: server.id,
      clientId: server.clientId,
      serverName: server.serverName,
      configPath: server.configPath,
      transport: 'stdio',
      command: typeof currentEntry.command === 'string' ? currentEntry.command : server.command,
      args: Array.isArray(currentEntry.args) ? currentEntry.args.map(String) : server.args,
      env:
        currentEntry.env && typeof currentEntry.env === 'object'
          ? Object.fromEntries(
              Object.entries(currentEntry.env).map(([k, v]) => [k, String(v)])
            )
          : server.env,
      url: null,
      rawConfig: cleanRaw,
      enabled: currentEntry.disabled !== true,
      wrapped: true,
    });

    mcpServers[server.serverName] = buildWrappedEntry(
      server.id,
      cliEntryPath,
      currentEntry.disabled === true
    );
    root.mcpServers = mcpServers;
    writeConfigSafely(server.configPath, root, server.clientId);
    return { wrapped: true };
  }

  // Server currently disabled & vaulted (not present in mcpServers)
  db.setServerFlags(serverId, { wrapped: true });
  return { wrapped: true, reason: 'Marked wrapped in DB (currently disabled in vault)' };
}

export function unwrapServer(db: PulseDb, serverId: string): { unwrapped: boolean } {
  const server = db.getServer(serverId);
  if (!server) {
    throw new Error(`Server not found: ${serverId}`);
  }

  const root = readJsonFile(server.configPath);
  const mcpServers =
    root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
      ? ({ ...(root.mcpServers as Record<string, McpServerConfig>) } as Record<
          string,
          McpServerConfig
        >)
      : {};

  const currentEntry = mcpServers[server.serverName];
  if (currentEntry) {
    const restored: McpServerConfig = { ...server.rawConfig };
    if (currentEntry.disabled === true || !server.enabled) {
      restored.disabled = true;
    } else {
      delete restored.disabled;
    }
    mcpServers[server.serverName] = restored;
    root.mcpServers = mcpServers;
    writeConfigSafely(server.configPath, root, server.clientId);
  }

  db.setServerFlags(serverId, { wrapped: false });
  return { unwrapped: true };
}

export function disableServer(
  db: PulseDb,
  serverId: string,
  cliEntryPath: string = getDefaultCliEntryPath()
): void {
  const server = db.getServer(serverId);
  if (!server) {
    throw new Error(`Server not found: ${serverId}`);
  }

  const def = getClientDefById(server.clientId);
  const root = readJsonFile(server.configPath);
  const mcpServers =
    root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
      ? ({ ...(root.mcpServers as Record<string, McpServerConfig>) } as Record<
          string,
          McpServerConfig
        >)
      : {};

  const vault = readVault();

  if (def.supportsDisabledFlag) {
    if (server.id in vault) {
      delete vault[server.id];
      writeVault(vault);
    }
    const existingEntry = mcpServers[server.serverName];
    if (existingEntry) {
      mcpServers[server.serverName] = { ...existingEntry, disabled: true };
    } else if (server.wrapped && server.transport === 'stdio') {
      mcpServers[server.serverName] = buildWrappedEntry(server.id, cliEntryPath, true);
    } else {
      mcpServers[server.serverName] = { ...server.rawConfig, disabled: true };
    }
    root.mcpServers = mcpServers;
    writeConfigSafely(server.configPath, root, server.clientId);
  } else {
    vault[server.id] = {
      clientId: server.clientId,
      serverName: server.serverName,
      configPath: server.configPath,
      rawConfig: { ...server.rawConfig },
      disabledAt: Date.now(),
    };
    writeVault(vault);
    if (server.serverName in mcpServers) {
      delete mcpServers[server.serverName];
      root.mcpServers = mcpServers;
      writeConfigSafely(server.configPath, root, server.clientId);
    }
  }

  db.setServerFlags(server.id, { enabled: false });
}

export function enableServer(
  db: PulseDb,
  serverId: string,
  cliEntryPath: string = getDefaultCliEntryPath()
): void {
  const server = db.getServer(serverId);
  if (!server) {
    throw new Error(`Server not found: ${serverId}`);
  }

  const vault = readVault();
  const vaultEntry = vault[server.id];
  const root = readJsonFile(server.configPath);
  const mcpServers =
    root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
      ? ({ ...(root.mcpServers as Record<string, McpServerConfig>) } as Record<
          string,
          McpServerConfig
        >)
      : {};

  const currentEntry = mcpServers[server.serverName];
  if (currentEntry) {
    const updated = { ...currentEntry };
    delete updated.disabled;
    mcpServers[server.serverName] = updated;
  } else {
    const baseConfig = vaultEntry?.rawConfig ?? server.rawConfig;
    if (server.wrapped && server.transport === 'stdio') {
      mcpServers[server.serverName] = buildWrappedEntry(server.id, cliEntryPath, false);
    } else {
      const clean = { ...baseConfig };
      delete clean.disabled;
      mcpServers[server.serverName] = clean;
    }
  }

  root.mcpServers = mcpServers;
  writeConfigSafely(server.configPath, root, server.clientId);

  if (vaultEntry) {
    delete vault[server.id];
    writeVault(vault);
  }

  db.setServerFlags(server.id, { enabled: true });
}
