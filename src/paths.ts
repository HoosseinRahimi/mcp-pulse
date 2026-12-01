import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function getPulseHome(): string {
  const dir = process.env.MCP_PULSE_HOME?.trim() || path.join(os.homedir(), '.mcp-pulse');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getDbPath(): string {
  return path.join(getPulseHome(), 'pulse.db');
}

export function getBackupsDir(): string {
  const dir = path.join(getPulseHome(), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getVaultPath(): string {
  return path.join(getPulseHome(), 'disabled-vault.json');
}

export function getLogsDir(): string {
  const dir = path.join(getPulseHome(), 'logs');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getServerLogPath(serverId: string): string {
  const safeName = serverId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(getLogsDir(), `${safeName}.log`);
}
