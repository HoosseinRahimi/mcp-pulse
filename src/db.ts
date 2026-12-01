import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getDbPath } from './paths.js';
import type {
  ActiveProcessRecord,
  ClientId,
  McpServerConfig,
  PolicySettings,
  ProfileRecord,
  RuntimeProcessState,
  ServerRecord,
  ToolUsageStat,
  TransportKind,
  UsageEventRecord,
} from './types.js';

export const DEFAULT_SETTINGS: PolicySettings = {
  inactiveDays: 14,
  minFrecency: 0.25,
  idleSleepSec: 600,
  ramBudgetMb: 1024,
  maxActiveServers: 8,
  lazySpawn: true,
};

interface RawServerRow {
  id: string;
  client_id: string;
  server_name: string;
  config_path: string;
  transport: string;
  command: string | null;
  args_json: string | null;
  env_json: string | null;
  url: string | null;
  raw_config_json: string;
  enabled: number;
  wrapped: number;
  pinned: number;
  idle_timeout_sec: number;
  last_seen_ram_mb: number | null;
  estimated_tokens: number | null;
  cached_init_json: string | null;
  cached_tools_json: string | null;
  created_at: number;
  updated_at: number;
}

interface RawUsageRow {
  id: number;
  server_id: string;
  client_id: string;
  method: string;
  tool_name: string | null;
  duration_ms: number | null;
  success: number;
  error_msg: string | null;
  created_at: number;
}

interface RawActiveProcessRow {
  server_id: string;
  proxy_pid: number;
  child_pid: number | null;
  state: string;
  started_at: number;
  last_activity_at: number;
}

interface RawProfileRow {
  name: string;
  description: string | null;
  server_ids_json: string;
  created_at: number;
}

function safeJsonParse<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class PulseDb {
  private readonly db: DatabaseSync;

  constructor(dbPath: string = getDbPath()) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
    this.seedDefaultSettings();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS servers (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        server_name TEXT NOT NULL,
        config_path TEXT NOT NULL,
        transport TEXT NOT NULL,
        command TEXT,
        args_json TEXT,
        env_json TEXT,
        url TEXT,
        raw_config_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        wrapped INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        idle_timeout_sec INTEGER NOT NULL DEFAULT 600,
        last_seen_ram_mb REAL,
        estimated_tokens INTEGER,
        cached_init_json TEXT,
        cached_tools_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        server_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        method TEXT NOT NULL,
        tool_name TEXT,
        duration_ms INTEGER,
        success INTEGER NOT NULL DEFAULT 1,
        error_msg TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_usage_server_time
        ON usage_events(server_id, created_at);

      CREATE TABLE IF NOT EXISTS ram_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        server_id TEXT NOT NULL,
        pid INTEGER,
        rss_mb REAL NOT NULL,
        process_count INTEGER NOT NULL DEFAULT 1,
        sampled_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS active_processes (
        server_id TEXT PRIMARY KEY,
        proxy_pid INTEGER NOT NULL,
        child_pid INTEGER,
        state TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS profiles (
        name TEXT PRIMARY KEY,
        description TEXT,
        server_ids_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `);
  }

  private seedDefaultSettings(): void {
    const stmt = this.db.prepare(
      'INSERT OR IGNORE INTO settings (key, value_json) VALUES (?, ?)'
    );
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      stmt.run(key, JSON.stringify(value));
    }
  }

  private mapServer(row: RawServerRow): ServerRecord {
    return {
      id: row.id,
      clientId: row.client_id as ClientId,
      serverName: row.server_name,
      configPath: row.config_path,
      transport: row.transport as TransportKind,
      command: row.command,
      args: safeJsonParse<string[]>(row.args_json, []),
      env: safeJsonParse<Record<string, string>>(row.env_json, {}),
      url: row.url,
      rawConfig: safeJsonParse<McpServerConfig>(row.raw_config_json, {}),
      enabled: row.enabled === 1,
      wrapped: row.wrapped === 1,
      pinned: row.pinned === 1,
      idleTimeoutSec: row.idle_timeout_sec,
      lastSeenRamMb: row.last_seen_ram_mb,
      estimatedTokens: row.estimated_tokens,
      cachedInitJson: row.cached_init_json,
      cachedToolsJson: row.cached_tools_json,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  upsertServer(input: {
    id: string;
    clientId: ClientId;
    serverName: string;
    configPath: string;
    transport: TransportKind;
    command: string | null;
    args: string[];
    env: Record<string, string>;
    url: string | null;
    rawConfig: McpServerConfig;
    enabled: boolean;
    wrapped: boolean;
    idleTimeoutSec?: number;
  }): ServerRecord {
    const now = Date.now();
    const existing = this.getServer(input.id);
    if (existing) {
      this.db
        .prepare(
          `UPDATE servers SET
             client_id = ?,
             server_name = ?,
             config_path = ?,
             transport = ?,
             command = ?,
             args_json = ?,
             env_json = ?,
             url = ?,
             raw_config_json = ?,
             enabled = ?,
             wrapped = ?,
             idle_timeout_sec = ?,
             updated_at = ?
           WHERE id = ?`
        )
        .run(
          input.clientId,
          input.serverName,
          input.configPath,
          input.transport,
          input.command,
          JSON.stringify(input.args),
          JSON.stringify(input.env),
          input.url,
          JSON.stringify(input.rawConfig),
          input.enabled ? 1 : 0,
          input.wrapped ? 1 : 0,
          input.idleTimeoutSec ?? existing.idleTimeoutSec,
          now,
          input.id
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO servers (
             id, client_id, server_name, config_path, transport,
             command, args_json, env_json, url, raw_config_json,
             enabled, wrapped, pinned, idle_timeout_sec,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
        )
        .run(
          input.id,
          input.clientId,
          input.serverName,
          input.configPath,
          input.transport,
          input.command,
          JSON.stringify(input.args),
          JSON.stringify(input.env),
          input.url,
          JSON.stringify(input.rawConfig),
          input.enabled ? 1 : 0,
          input.wrapped ? 1 : 0,
          input.idleTimeoutSec ?? DEFAULT_SETTINGS.idleSleepSec,
          now,
          now
        );
    }
    return this.getServer(input.id)!;
  }

  getServer(id: string): ServerRecord | null {
    const row = this.db
      .prepare('SELECT * FROM servers WHERE id = ?')
      .get(id) as RawServerRow | undefined;
    return row ? this.mapServer(row) : null;
  }

  deleteServer(id: string): void {
    this.db.prepare('DELETE FROM active_processes WHERE server_id = ?').run(id);
    this.db.prepare('DELETE FROM servers WHERE id = ?').run(id);
  }

  listServers(clientId?: ClientId): ServerRecord[] {
    const rows = (
      clientId
        ? this.db
            .prepare('SELECT * FROM servers WHERE client_id = ? ORDER BY server_name ASC')
            .all(clientId)
        : this.db
            .prepare('SELECT * FROM servers ORDER BY client_id ASC, server_name ASC')
            .all()
    ) as unknown as RawServerRow[];
    return rows.map((r) => this.mapServer(r));
  }

  setServerFlags(
    id: string,
    flags: Partial<{
      enabled: boolean;
      wrapped: boolean;
      pinned: boolean;
      idleTimeoutSec: number;
      lastSeenRamMb: number | null;
      estimatedTokens: number | null;
    }>
  ): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];

    if (flags.enabled !== undefined) {
      sets.push('enabled = ?');
      values.push(flags.enabled ? 1 : 0);
    }
    if (flags.wrapped !== undefined) {
      sets.push('wrapped = ?');
      values.push(flags.wrapped ? 1 : 0);
    }
    if (flags.pinned !== undefined) {
      sets.push('pinned = ?');
      values.push(flags.pinned ? 1 : 0);
    }
    if (flags.idleTimeoutSec !== undefined) {
      sets.push('idle_timeout_sec = ?');
      values.push(flags.idleTimeoutSec);
    }
    if (flags.lastSeenRamMb !== undefined) {
      sets.push('last_seen_ram_mb = ?');
      values.push(flags.lastSeenRamMb);
    }
    if (flags.estimatedTokens !== undefined) {
      sets.push('estimated_tokens = ?');
      values.push(flags.estimatedTokens);
    }

    if (sets.length === 0) return;

    sets.push('updated_at = ?');
    values.push(Date.now());
    values.push(id);

    this.db.prepare(`UPDATE servers SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  updateServerCache(
    id: string,
    cache: Partial<{
      cachedInitJson: string | null;
      cachedToolsJson: string | null;
      estimatedTokens: number | null;
    }>
  ): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];

    if (cache.cachedInitJson !== undefined) {
      sets.push('cached_init_json = ?');
      values.push(cache.cachedInitJson);
    }
    if (cache.cachedToolsJson !== undefined) {
      sets.push('cached_tools_json = ?');
      values.push(cache.cachedToolsJson);
    }
    if (cache.estimatedTokens !== undefined) {
      sets.push('estimated_tokens = ?');
      values.push(cache.estimatedTokens);
    }

    if (sets.length === 0) return;

    sets.push('updated_at = ?');
    values.push(Date.now());
    values.push(id);

    this.db.prepare(`UPDATE servers SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  recordUsage(input: {
    serverId: string;
    clientId: ClientId;
    method: string;
    toolName?: string | null;
    durationMs?: number | null;
    success?: boolean;
    errorMsg?: string | null;
    createdAt?: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO usage_events (
           server_id, client_id, method, tool_name, duration_ms, success, error_msg, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.serverId,
        input.clientId,
        input.method,
        input.toolName ?? null,
        input.durationMs ?? null,
        input.success === false ? 0 : 1,
        input.errorMsg ?? null,
        input.createdAt ?? Date.now()
      );
  }

  getUsageEvents(serverId?: string, sinceMs?: number): UsageEventRecord[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (serverId) {
      conditions.push('server_id = ?');
      params.push(serverId);
    }
    if (sinceMs !== undefined) {
      conditions.push('created_at >= ?');
      params.push(sinceMs);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM usage_events ${where} ORDER BY created_at DESC`)
      .all(...params) as unknown as RawUsageRow[];

    return rows.map((r) => ({
      id: r.id,
      serverId: r.server_id,
      clientId: r.client_id as ClientId,
      method: r.method,
      toolName: r.tool_name,
      durationMs: r.duration_ms,
      success: r.success === 1,
      errorMsg: r.error_msg,
      createdAt: r.created_at,
    }));
  }

  getToolBreakdown(serverId: string): ToolUsageStat[] {
    const rows = this.db
      .prepare(
        `SELECT
           COALESCE(tool_name, method) AS tool_name,
           COUNT(*) AS call_count,
           SUM(success) AS success_count,
           AVG(duration_ms) AS avg_duration_ms,
           MAX(created_at) AS last_used_at
         FROM usage_events
         WHERE server_id = ? AND method IN ('tools/call', 'resources/read', 'prompts/get')
         GROUP BY COALESCE(tool_name, method)
         ORDER BY call_count DESC, last_used_at DESC`
      )
      .all(serverId) as unknown as Array<{
      tool_name: string;
      call_count: number;
      success_count: number;
      avg_duration_ms: number | null;
      last_used_at: number;
    }>;

    return rows.map((r) => ({
      toolName: r.tool_name,
      callCount: Number(r.call_count),
      successCount: Number(r.success_count),
      avgDurationMs: r.avg_duration_ms !== null ? Math.round(r.avg_duration_ms) : null,
      lastUsedAt: Number(r.last_used_at),
    }));
  }

  recordRamSample(serverId: string, pid: number | null, rssMb: number, processCount = 1): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO ram_samples (server_id, pid, rss_mb, process_count, sampled_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(serverId, pid, rssMb, processCount, now);

    this.setServerFlags(serverId, { lastSeenRamMb: rssMb });
  }

  upsertActiveProcess(input: {
    serverId: string;
    proxyPid: number;
    childPid: number | null;
    state: RuntimeProcessState;
    startedAt?: number;
    lastActivityAt?: number;
  }): void {
    const now = Date.now();
    const existing = this.db
      .prepare('SELECT started_at FROM active_processes WHERE server_id = ?')
      .get(input.serverId) as { started_at: number } | undefined;

    const startedAt = input.startedAt ?? existing?.started_at ?? now;
    const lastActivityAt = input.lastActivityAt ?? now;

    this.db
      .prepare(
        `INSERT INTO active_processes (server_id, proxy_pid, child_pid, state, started_at, last_activity_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(server_id) DO UPDATE SET
           proxy_pid = excluded.proxy_pid,
           child_pid = excluded.child_pid,
           state = excluded.state,
           last_activity_at = excluded.last_activity_at`
      )
      .run(
        input.serverId,
        input.proxyPid,
        input.childPid,
        input.state,
        startedAt,
        lastActivityAt
      );
  }

  clearActiveProcess(serverId: string): void {
    this.db.prepare('DELETE FROM active_processes WHERE server_id = ?').run(serverId);
  }

  listActiveProcesses(): ActiveProcessRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM active_processes ORDER BY last_activity_at DESC')
      .all() as unknown as RawActiveProcessRow[];
    return rows.map((r) => ({
      serverId: r.server_id,
      proxyPid: r.proxy_pid,
      childPid: r.child_pid,
      state: r.state as RuntimeProcessState,
      startedAt: r.started_at,
      lastActivityAt: r.last_activity_at,
    }));
  }

  saveProfile(name: string, serverIds: string[], description?: string | null): ProfileRecord {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO profiles (name, description, server_ids_json, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           description = excluded.description,
           server_ids_json = excluded.server_ids_json`
      )
      .run(name, description ?? null, JSON.stringify(serverIds), now);

    return this.getProfile(name)!;
  }

  getProfile(name: string): ProfileRecord | null {
    const row = this.db
      .prepare('SELECT * FROM profiles WHERE name = ?')
      .get(name) as RawProfileRow | undefined;
    if (!row) return null;
    return {
      name: row.name,
      description: row.description,
      serverIds: safeJsonParse<string[]>(row.server_ids_json, []),
      createdAt: row.created_at,
    };
  }

  listProfiles(): ProfileRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM profiles ORDER BY name ASC')
      .all() as unknown as RawProfileRow[];
    return rows.map((row) => ({
      name: row.name,
      description: row.description,
      serverIds: safeJsonParse<string[]>(row.server_ids_json, []),
      createdAt: row.created_at,
    }));
  }

  deleteProfile(name: string): boolean {
    const res = this.db.prepare('DELETE FROM profiles WHERE name = ?').run(name);
    return Number(res.changes) > 0;
  }

  getSettings(): PolicySettings {
    const rows = this.db.prepare('SELECT key, value_json FROM settings').all() as unknown as Array<{
      key: string;
      value_json: string;
    }>;
    const result: PolicySettings = { ...DEFAULT_SETTINGS };
    for (const row of rows) {
      if (row.key in result) {
        (result as unknown as Record<string, unknown>)[row.key] = safeJsonParse(
          row.value_json,
          (DEFAULT_SETTINGS as unknown as Record<string, unknown>)[row.key]
        );
      }
    }
    return result;
  }

  updateSettings(partial: Partial<PolicySettings>): PolicySettings {
    const stmt = this.db.prepare(
      `INSERT INTO settings (key, value_json) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`
    );
    for (const [key, value] of Object.entries(partial)) {
      if (key in DEFAULT_SETTINGS && value !== undefined) {
        stmt.run(key, JSON.stringify(value));
      }
    }
    return this.getSettings();
  }

  close(): void {
    this.db.close();
  }
}
