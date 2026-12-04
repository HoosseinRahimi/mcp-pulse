import fs from 'node:fs';
import {
  getClientDefinitions,
  getEmbeddedOriginal,
  isWrappedConfig,
  listBackups,
  scanAllClients,
} from './clients.js';
import type { PulseDb } from './db.js';
import { isPidAlive } from './process-monitor.js';
import { getPulseHome } from './paths.js';
import type { McpServerConfig } from './types.js';

export type DoctorStatus = 'ok' | 'warn' | 'fail';

export interface DoctorCheck {
  name: string;
  status: DoctorStatus;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  home: string;
  nodeVersion: string;
  checks: DoctorCheck[];
}

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 13;

function nodeVersionOk(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map((part) => Number.parseInt(part, 10));
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  if (major > MIN_NODE_MAJOR) return true;
  if (major < MIN_NODE_MAJOR) return false;
  return minor >= MIN_NODE_MINOR;
}

function readJson(filePath: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * End-to-end health check: runtime, local state, client configs, wrapping and
 * leftover proxy processes. Returns data so it can also be printed as JSON.
 */
export function runDoctor(db: PulseDb): DoctorReport {
  const checks: DoctorCheck[] = [];
  const add = (name: string, status: DoctorStatus, detail: string): void => {
    checks.push({ name, status, detail });
  };

  const nodeVersion = process.versions.node;
  add(
    'node',
    nodeVersionOk(nodeVersion) ? 'ok' : 'fail',
    nodeVersionOk(nodeVersion)
      ? `Node ${nodeVersion} is supported`
      : `Node ${nodeVersion} is too old; node:sqlite needs Node >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}`
  );

  const home = getPulseHome();
  try {
    fs.accessSync(home, fs.constants.W_OK);
    add('state directory', 'ok', `${home} is writable`);
  } catch {
    add('state directory', 'fail', `${home} is not writable`);
  }

  const servers = db.listServers();
  add('database', servers.length > 0 ? 'ok' : 'warn', `${servers.length} server(s) tracked`);

  const defs = getClientDefinitions();
  let foundClients = 0;
  for (const def of defs) {
    if (!fs.existsSync(def.configPath)) continue;
    foundClients++;
    if (readJson(def.configPath) === null) {
      add(`config: ${def.id}`, 'fail', `${def.configPath} is not valid JSON`);
    }
  }
  add(
    'client configs',
    foundClients > 0 ? 'ok' : 'warn',
    foundClients > 0
      ? `${foundClients} config file(s) found`
      : 'no client config files found; pass MCP_PULSE_CLIENTS_JSON to point at custom ones'
  );

  let brokenWraps = 0;
  let wrapsWithoutOriginal = 0;
  for (const def of defs) {
    if (!fs.existsSync(def.configPath)) continue;
    const root = readJson(def.configPath);
    if (!root) continue;
    const path_ = def.serversPath ?? ['mcpServers'];
    let node: unknown = root;
    for (const part of path_) {
      if (!node || typeof node !== 'object') {
        node = null;
        break;
      }
      node = (node as Record<string, unknown>)[part];
    }
    if (!node || typeof node !== 'object') continue;
    for (const [name, entry] of Object.entries(node as Record<string, Record<string, unknown>>)) {
      if (!entry || typeof entry !== 'object') continue;
      if (!isWrappedConfig(entry as McpServerConfig)) continue;
      if (!getEmbeddedOriginal(entry as McpServerConfig)) {
        wrapsWithoutOriginal++;
        add(
          `wrap: ${def.id}:${name}`,
          'warn',
          'wrapped entry has no embedded original; restore it from ~/.mcp-pulse/backups if the database is lost'
        );
      }
    }
  }

  for (const server of servers) {
    if (!server.wrapped) continue;
    if (server.transport === 'stdio' && !server.command) {
      brokenWraps++;
      add(
        `server: ${server.id}`,
        'fail',
        'wrapped but has no original command; re-wrap it or run "mcp-pulse unwrap"'
      );
    }
  }
  if (brokenWraps === 0) {
    add('wrapped servers', 'ok', 'all wrapped servers have their original command');
  }
  if (wrapsWithoutOriginal > 0) {
    add(
      'embedded originals',
      'warn',
      `${wrapsWithoutOriginal} wrapped entr(ies) predate embedded originals; run "mcp-pulse wrap --all" to add them`
    );
  }

  const stale = db.listActiveProcesses().filter((proc) => !isPidAlive(proc.proxyPid));
  add(
    'processes',
    stale.length === 0 ? 'ok' : 'warn',
    stale.length === 0
      ? 'no stale proxy processes recorded'
      : `${stale.length} stale proxy record(s); run "mcp-pulse clean-zombies"`
  );

  const backups = listBackups();
  add('backups', backups.length > 0 ? 'ok' : 'warn', `${backups.length} config backup(s) available`);

  return {
    ok: !checks.some((check) => check.status === 'fail'),
    home,
    nodeVersion,
    checks,
  };
}

/** Scans clients as part of the doctor run so counts reflect the current configs. */
export function refreshThenDiagnose(db: PulseDb): DoctorReport {
  scanAllClients(db);
  return runDoctor(db);
}
