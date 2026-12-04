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
  /**
   * Dot path inside the config JSON that holds the server map.
   * Defaults to `['mcpServers']`; project scopes use `['projects', '<dir>', 'mcpServers']`.
   */
  serversPath?: string[];
}

export interface ScanSummary {
  clientsFound: Array<{ id: ClientId; label: string; configPath: string; serverCount: number }>;
  servers: ServerRecord[];
}

export interface BackupEntry {
  file: string;
  path: string;
  clientId: string;
  createdAt: number;
  sizeBytes: number;
}

export interface RestoreResult {
  backupPath: string;
  configPath: string;
  safetyBackup: string | null;
  serverCount: number;
}

interface DisabledVaultEntry {
  clientId: ClientId;
  serverName: string;
  configPath: string;
  rawConfig: McpServerConfig;
  disabledAt: number;
  serversPath?: string[];
}

type DisabledVault = Record<string, DisabledVaultEntry>;

/** Key added next to a wrapped entry so the original config survives a lost database. */
export const EMBEDDED_METADATA_KEY = '_mcpPulse';

const DEFAULT_SERVERS_PATH = ['mcpServers'];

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

function getServersPath(def: ClientDefinition): string[] {
  return def.serversPath && def.serversPath.length > 0 ? def.serversPath : DEFAULT_SERVERS_PATH;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Reads the `mcpServers`-like map of a definition without creating any nodes. */
function readServers(
  root: Record<string, unknown>,
  def: ClientDefinition
): Record<string, McpServerConfig> {
  const parts = getServersPath(def);
  let node: Record<string, unknown> = root;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    if (!isPlainObject(next)) return {};
    node = next;
  }
  const leaf = parts[parts.length - 1];
  const value = node[leaf];
  return isPlainObject(value) ? { ...(value as Record<string, McpServerConfig>) } : {};
}

/** Writes the `mcpServers`-like map, creating intermediate nodes when needed. */
function writeServers(
  root: Record<string, unknown>,
  def: ClientDefinition,
  servers: Record<string, McpServerConfig>
): void {
  const parts = getServersPath(def);
  let node: Record<string, unknown> = root;
  for (const part of parts.slice(0, -1)) {
    if (!isPlainObject(node[part])) {
      node[part] = {};
    }
    node = node[part] as Record<string, unknown>;
  }
  node[parts[parts.length - 1]] = servers;
}


export function getClientDefinitions(): ClientDefinition[] {
  const overrideRaw = process.env.MCP_PULSE_CLIENTS_JSON?.trim();
  const labels: Record<string, { label: string; supportsDisabledFlag: boolean }> = {
    'claude-desktop': { label: 'Claude Desktop', supportsDisabledFlag: false },
    cursor: { label: 'Cursor', supportsDisabledFlag: true },
    antigravity: { label: 'Antigravity', supportsDisabledFlag: true },
    'claude-code': { label: 'Claude Code', supportsDisabledFlag: false },
    windsurf: { label: 'Windsurf', supportsDisabledFlag: true },
    cline: { label: 'Cline (VS Code)', supportsDisabledFlag: true },
    'claude-code-project': { label: 'Claude Code (project)', supportsDisabledFlag: false },
    'cursor-project': { label: 'Cursor (project)', supportsDisabledFlag: true },
  };

  if (overrideRaw) {
    const parsed = JSON.parse(overrideRaw) as Record<string, string>;
    const defs: ClientDefinition[] = [];
    for (const [id, configPath] of Object.entries(parsed)) {
      if (!configPath) continue;
      const meta = labels[id] ?? { label: id, supportsDisabledFlag: true };
      defs.push({
        id,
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

  const defs: ClientDefinition[] = [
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

  // Project-scoped configs for the directory mcp-pulse runs in
  defs.push(
    {
      id: 'claude-code-project',
      label: labels['claude-code-project'].label,
      configPath: path.join(process.cwd(), '.mcp.json'),
      supportsDisabledFlag: false,
    },
    {
      id: 'cursor-project',
      label: labels['cursor-project'].label,
      configPath: path.join(process.cwd(), '.cursor', 'mcp.json'),
      supportsDisabledFlag: true,
    }
  );

  // Project-scoped servers recorded inside ~/.claude.json under `projects`
  try {
    const claudeJsonPath = path.join(home, '.claude.json');
    if (fs.existsSync(claudeJsonPath)) {
      const claudeRoot = readJsonFile(claudeJsonPath);
      const projects = isPlainObject(claudeRoot.projects) ? claudeRoot.projects : {};
      for (const [projectDir, projectValue] of Object.entries(projects)) {
        if (!isPlainObject(projectValue)) continue;
        const projectServers = projectValue.mcpServers;
        if (!isPlainObject(projectServers)) continue;
        if (Object.keys(projectServers).length === 0) continue;
        defs.push({
          id: `claude-code@${projectDir}`,
          label: `Claude Code (${projectDir})`,
          configPath: claudeJsonPath,
          supportsDisabledFlag: false,
          serversPath: ['projects', projectDir, 'mcpServers'],
        });
      }
    }
  } catch {
    // A malformed ~/.claude.json must not stop discovery of everything else
  }

  return defs;
}

export function getClientDefById(clientId: ClientId): ClientDefinition {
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

/** How many timestamped config backups are kept; older ones are pruned. */
const MAX_BACKUPS = 50;

const BACKUP_NAME_PATTERN = /^(.+)-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-\d+-\d+\.json$/;

export function listBackups(): BackupEntry[] {
  const dir = getBackupsDir();
  if (!fs.existsSync(dir)) return [];
  const entries: BackupEntry[] = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    const fullPath = path.join(dir, file);
    try {
      const stat = fs.statSync(fullPath);
      entries.push({
        file,
        path: fullPath,
        clientId: BACKUP_NAME_PATTERN.exec(file)?.[1] ?? 'unknown',
        createdAt: stat.mtimeMs,
        sizeBytes: stat.size,
      });
    } catch {
      // Skip unreadable backups
    }
  }
  return entries.sort((a, b) => b.createdAt - a.createdAt);
}

function pruneBackups(): void {
  try {
    const dir = getBackupsDir();
    const entries = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .sort();
    const excess = entries.length - MAX_BACKUPS;
    for (const stale of entries.slice(0, Math.max(0, excess))) {
      fs.rmSync(path.join(dir, stale), { force: true });
    }
  } catch {
    // Backup pruning is best effort and must never block a config write
  }
}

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
    pruneBackups();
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

/** Restores a timestamped backup over its client config (the current file is backed up first). */
export function restoreBackup(fileNameOrPath: string): RestoreResult {
  const baseName = path.basename(fileNameOrPath);
  const backup = listBackups().find((b) => b.file === baseName || b.path === fileNameOrPath);
  if (!backup) {
    throw new Error(`Backup not found: ${fileNameOrPath}. Run "mcp-pulse backups list".`);
  }

  const def = getClientDefinitions().find((d) => d.id === backup.clientId);
  if (!def) {
    throw new Error(
      `No configured client matches backup "${backup.file}" (client "${backup.clientId}").`
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(backup.path, 'utf8'));
  } catch (err) {
    throw new Error(
      `Backup "${backup.file}" is not valid JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Backup "${backup.file}" does not contain a JSON object`);
  }

  const safetyBackup = writeConfigSafely(def.configPath, parsed, def.id);
  return {
    backupPath: backup.path,
    configPath: def.configPath,
    safetyBackup,
    serverCount: Object.keys(readServers(parsed, def)).length,
  };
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

function stripMetadata(cfg: McpServerConfig): McpServerConfig {
  const clean: McpServerConfig = { ...cfg };
  delete clean.disabled;
  delete clean[EMBEDDED_METADATA_KEY];
  return clean;
}

/** Returns the original config embedded in a wrapped entry, if any. */
export function getEmbeddedOriginal(cfg: McpServerConfig): McpServerConfig | null {
  const meta = cfg[EMBEDDED_METADATA_KEY];
  if (!isPlainObject(meta)) return null;
  const original = meta.original;
  if (!isPlainObject(original)) return null;
  return stripMetadata(original as McpServerConfig);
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

function configFields(cfg: McpServerConfig): {
  transport: TransportKind;
  command: string | null;
  args: string[];
  env: Record<string, string>;
  url: string | null;
  rawConfig: McpServerConfig;
} {
  return {
    transport: detectTransport(cfg),
    command: typeof cfg.command === 'string' ? cfg.command : null,
    args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
    env: isPlainObject(cfg.env)
      ? Object.fromEntries(Object.entries(cfg.env).map(([k, v]) => [k, String(v)]))
      : {},
    url: extractUrl(cfg),
    rawConfig: stripMetadata(cfg),
  };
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

    const mcpServers = readServers(root, def);
    const names = Object.keys(mcpServers);

    // Mark the client as scanned even when its server map is empty, so servers
    // removed by hand from the file are pruned instead of lingering in the DB.
    scannedClientIds.add(def.id);
    if (names.length > 0) {
      clientsFound.push({
        id: def.id,
        label: def.label,
        configPath: def.configPath,
        serverCount: names.length,
      });
    }

    for (const serverName of names) {
      const entry = mcpServers[serverName] ?? {};
      const id = `${def.id}:${serverName}`;
      activeIds.add(id);
      const wrapped = isWrappedConfig(entry);
      const existing = db.getServer(id);
      const enabled = entry.disabled !== true;

      if (wrapped) {
        // Prefer the original embedded in the config: it survives a deleted database.
        const source = getEmbeddedOriginal(entry) ?? existing?.rawConfig ?? {};
        db.upsertServer({
          id,
          clientId: def.id,
          serverName,
          configPath: def.configPath,
          ...configFields(source),
          enabled,
          wrapped: true,
        });
      } else {
        db.upsertServer({
          id,
          clientId: def.id,
          serverName,
          configPath: def.configPath,
          ...configFields(entry),
          enabled,
          wrapped: false,
        });
      }
    }
  }

  // Ensure servers parked in the disabled vault remain tracked in DB
  for (const [id, vaultEntry] of Object.entries(vault)) {
    activeIds.add(id);
    const existing = db.getServer(id);
    if (!existing) {
      db.upsertServer({
        id,
        clientId: vaultEntry.clientId,
        serverName: vaultEntry.serverName,
        configPath: vaultEntry.configPath,
        ...configFields(vaultEntry.rawConfig),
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

  // Keep the local database bounded (expired history + rows of removed servers)
  db.pruneOldData();

  return {
    clientsFound,
    servers: db.listServers(),
  };
}

function buildWrappedEntry(
  serverId: string,
  cliEntryPath: string,
  disabled: boolean,
  original?: McpServerConfig
): McpServerConfig {
  const entry: McpServerConfig = {
    command: process.execPath,
    args: [cliEntryPath, 'proxy', '--server-id', serverId],
  };
  if (process.env.MCP_PULSE_HOME?.trim()) {
    entry.env = { MCP_PULSE_HOME: process.env.MCP_PULSE_HOME.trim() };
  }
  if (original) {
    entry[EMBEDDED_METADATA_KEY] = { original: stripMetadata(original) };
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
  if (server.transport === 'stdio' && !server.command) {
    return { wrapped: false, reason: 'stdio server has no command configured' };
  }
  if (server.transport === 'remote' && !server.url) {
    return { wrapped: false, reason: 'Remote server has no url to proxy' };
  }

  const def = getClientDefById(server.clientId);
  const root = readJsonFile(server.configPath);
  const mcpServers = readServers(root, def);

  const currentEntry = mcpServers[server.serverName];
  if (currentEntry) {
    if (isWrappedConfig(currentEntry)) {
      db.setServerFlags(serverId, { wrapped: true });
      return { wrapped: true, reason: 'Already wrapped' };
    }
    // Refresh clean raw config before wrapping
    const cleanRaw = stripMetadata(currentEntry);
    db.upsertServer({
      id: server.id,
      clientId: server.clientId,
      serverName: server.serverName,
      configPath: server.configPath,
      ...configFields(cleanRaw),
      enabled: currentEntry.disabled !== true,
      wrapped: true,
    });

    mcpServers[server.serverName] = buildWrappedEntry(
      server.id,
      cliEntryPath,
      currentEntry.disabled === true,
      cleanRaw
    );
    writeServers(root, def, mcpServers);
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

  const def = getClientDefById(server.clientId);
  const root = readJsonFile(server.configPath);
  const mcpServers = readServers(root, def);

  const currentEntry = mcpServers[server.serverName];
  if (currentEntry) {
    const original = getEmbeddedOriginal(currentEntry) ?? server.rawConfig;
    const restored: McpServerConfig = { ...original };
    if (currentEntry.disabled === true || !server.enabled) {
      restored.disabled = true;
    } else {
      delete restored.disabled;
    }
    mcpServers[server.serverName] = restored;
    writeServers(root, def, mcpServers);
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
  const mcpServers = readServers(root, def);

  const vault = readVault();

  if (def.supportsDisabledFlag) {
    if (server.id in vault) {
      delete vault[server.id];
      writeVault(vault);
    }
    const existingEntry = mcpServers[server.serverName];
    if (existingEntry) {
      mcpServers[server.serverName] = { ...existingEntry, disabled: true };
    } else if (server.wrapped) {
      mcpServers[server.serverName] = buildWrappedEntry(
        server.id,
        cliEntryPath,
        true,
        server.rawConfig
      );
    } else {
      mcpServers[server.serverName] = { ...server.rawConfig, disabled: true };
    }
    writeServers(root, def, mcpServers);
    writeConfigSafely(server.configPath, root, server.clientId);
  } else {
    vault[server.id] = {
      clientId: server.clientId,
      serverName: server.serverName,
      configPath: server.configPath,
      rawConfig: { ...server.rawConfig },
      disabledAt: Date.now(),
      serversPath: getServersPath(def),
    };
    writeVault(vault);
    if (server.serverName in mcpServers) {
      delete mcpServers[server.serverName];
      writeServers(root, def, mcpServers);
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

  const def = getClientDefById(server.clientId);
  const vault = readVault();
  const vaultEntry = vault[server.id];
  const root = readJsonFile(server.configPath);
  const mcpServers = readServers(root, def);

  const currentEntry = mcpServers[server.serverName];
  if (currentEntry) {
    const updated = { ...currentEntry };
    delete updated.disabled;
    mcpServers[server.serverName] = updated;
  } else {
    const baseConfig = vaultEntry?.rawConfig ?? server.rawConfig;
    if (server.wrapped) {
      mcpServers[server.serverName] = buildWrappedEntry(server.id, cliEntryPath, false, baseConfig);
    } else {
      mcpServers[server.serverName] = stripMetadata(baseConfig);
    }
  }

  writeServers(root, def, mcpServers);
  writeConfigSafely(server.configPath, root, server.clientId);

  if (vaultEntry) {
    delete vault[server.id];
    writeVault(vault);
  }

  db.setServerFlags(server.id, { enabled: true });
}
