import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  getEmbeddedOriginal,
  isWrappedConfig,
  listBackups,
  restoreBackup,
  scanAllClients,
  unwrapServer,
  wrapServer,
} from '../dist/clients.js';
import { PulseDb } from '../dist/db.js';
import { runDoctor } from '../dist/doctor.js';
import { computeFrecency, previewOptimization } from '../dist/ranking.js';
import { estimateSchemaTokens } from '../dist/tokens.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const LEGACY_SERVERS_DDL = `
  CREATE TABLE servers (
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
`;

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readJson(filePath: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, any>;
}

describe('Regressions: schema migration and data retention', () => {
  let tmpDir: string;
  let db: PulseDb;

  beforeEach(() => {
    tmpDir = makeTmpDir('mcp-pulse-regress-');
    process.env.MCP_PULSE_HOME = path.join(tmpDir, 'pulse-home');
    db = new PulseDb(path.join(tmpDir, 'pulse.db'));
  });

  afterEach(() => {
    db.close();
    delete process.env.MCP_PULSE_HOME;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rebuilds a legacy NOT NULL idle_timeout_sec column so the global setting applies', () => {
    const legacyDir = makeTmpDir('mcp-pulse-legacy-');
    const legacyPath = path.join(legacyDir, 'pulse.db');
    const legacy = new DatabaseSync(legacyPath);
    legacy.exec(LEGACY_SERVERS_DDL);
    const insert = legacy.prepare(
      `INSERT INTO servers (id, client_id, server_name, config_path, transport, command, args_json, env_json, raw_config_json, idle_timeout_sec, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    insert.run('cursor:default', 'cursor', 'default', '/tmp/c.json', 'stdio', 'npx', '[]', '{}', '{}', 600, 1, 1);
    insert.run('cursor:override', 'cursor', 'override', '/tmp/c.json', 'stdio', 'npx', '[]', '{}', '{}', 45, 1, 1);
    legacy.close();

    const migrated = new PulseDb(legacyPath);
    try {
      // The legacy default value means "no override" and must become null
      assert.equal(migrated.getServer('cursor:default')?.idleTimeoutSec, null);
      assert.equal(migrated.getServer('cursor:override')?.idleTimeoutSec, 45);
      assert.equal(migrated.getSettings().idleSleepSec, 600);
      assert.equal(migrated.getSettings().charsPerToken, 4);

      // A fresh row keeps "no override" too, and an explicit value still sticks
      migrated.upsertServer({
        id: 'cursor:fresh',
        clientId: 'cursor',
        serverName: 'fresh',
        configPath: '/tmp/c.json',
        transport: 'stdio',
        command: 'npx',
        args: [],
        env: {},
        url: null,
        rawConfig: {},
        enabled: true,
        wrapped: false,
      });
      assert.equal(migrated.getServer('cursor:fresh')?.idleTimeoutSec, null);
    } finally {
      migrated.close();
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  it('prunes expired usage history and history of servers that no longer exist', () => {
    db.upsertServer({
      id: 'cursor:a',
      clientId: 'cursor',
      serverName: 'a',
      configPath: path.join(tmpDir, 'c.json'),
      transport: 'stdio',
      command: 'npx',
      args: [],
      env: {},
      url: null,
      rawConfig: {},
      enabled: true,
      wrapped: true,
    });

    const now = Date.now();
    db.recordUsage({ serverId: 'cursor:a', clientId: 'cursor', method: 'tools/call', createdAt: now });
    db.recordUsage({
      serverId: 'cursor:a',
      clientId: 'cursor',
      method: 'tools/call',
      createdAt: now - 120 * DAY_MS,
    });
    db.recordUsage({
      serverId: 'cursor:ghost',
      clientId: 'cursor',
      method: 'tools/call',
      createdAt: now,
    });

    const removed = db.pruneOldData();
    assert.equal(removed.removedUsageEvents, 1, 'event older than the retention window');
    assert.equal(removed.removedOrphanEvents, 1, 'event of a server that no longer exists');
    assert.equal(db.getUsageEvents('cursor:a').length, 1);
  });

  it('caps raw RAM samples per server', () => {
    db.upsertServer({
      id: 'cursor:ram',
      clientId: 'cursor',
      serverName: 'ram',
      configPath: path.join(tmpDir, 'c.json'),
      transport: 'stdio',
      command: 'npx',
      args: [],
      env: {},
      url: null,
      rawConfig: {},
      enabled: true,
      wrapped: true,
    });
    for (let i = 0; i < 520; i++) {
      db.recordRamSample('cursor:ram', 1000 + i, 50 + i, 1);
    }
    assert.equal(db.getServer('cursor:ram')?.lastSeenRamMb, 569);
  });
});

describe('Regressions: scoring inputs', () => {
  it('does not let protocol traffic (tools/list, initialize) inflate frecency', () => {
    const now = Date.now();
    const score = computeFrecency(
      [
        {
          id: 1,
          serverId: 'a',
          clientId: 'cursor',
          method: 'tools/list',
          toolName: null,
          durationMs: 5,
          success: true,
          errorMsg: null,
          createdAt: now,
        },
        {
          id: 2,
          serverId: 'a',
          clientId: 'cursor',
          method: 'initialize',
          toolName: null,
          durationMs: 5,
          success: true,
          errorMsg: null,
          createdAt: now,
        },
      ],
      now
    );
    assert.equal(score, 0);
  });

  it('estimates tool-schema tokens from names, descriptions and schemas only', () => {
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      result: {
        tools: [
          {
            name: 'echo_tool',
            description: 'Echoes its input',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          },
        ],
        padding: 'x'.repeat(4000),
      },
    });
    const tokens = estimateSchemaTokens(payload, 4);
    assert.ok(tokens > 0);
    assert.ok(tokens < Math.ceil(payload.length / 4), 'must ignore the protocol envelope');
  });
});

describe('Regressions: wrapping survives a lost database', () => {
  let tmpDir: string;
  let cursorPath: string;
  let dbPath: string;
  let db: PulseDb;

  beforeEach(() => {
    tmpDir = makeTmpDir('mcp-pulse-wrap-');
    process.env.MCP_PULSE_HOME = path.join(tmpDir, 'pulse-home');
    cursorPath = path.join(tmpDir, 'cursor-mcp.json');
    dbPath = path.join(tmpDir, 'pulse.db');

    fs.writeFileSync(
      cursorPath,
      JSON.stringify(
        { mcpServers: { fsTool: { command: 'npx', args: ['-y', 'pkg'], env: { ROOT: '/tmp' } } } },
        null,
        2
      ),
      'utf8'
    );
    process.env.MCP_PULSE_CLIENTS_JSON = JSON.stringify({ cursor: cursorPath });
    db = new PulseDb(dbPath);
  });

  afterEach(() => {
    db.close();
    delete process.env.MCP_PULSE_HOME;
    delete process.env.MCP_PULSE_CLIENTS_JSON;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('embeds the original config, rebuilds it after DB loss, and unwraps from the config', () => {
    scanAllClients(db);
    const wrapResult = wrapServer(db, 'cursor:fsTool', '/fake/cli.js');
    assert.equal(wrapResult.wrapped, true);

    const wrappedEntry = readJson(cursorPath).mcpServers.fsTool;
    assert.ok(isWrappedConfig(wrappedEntry));
    assert.deepEqual(getEmbeddedOriginal(wrappedEntry), {
      command: 'npx',
      args: ['-y', 'pkg'],
      env: { ROOT: '/tmp' },
    });

    // Simulate a user deleting ~/.mcp-pulse: the config alone must be recoverable
    db.close();
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(path.join(tmpDir, 'pulse-home'), { recursive: true, force: true });

    db = new PulseDb(dbPath);
    scanAllClients(db);
    const rebuilt = db.getServer('cursor:fsTool');
    assert.equal(rebuilt?.command, 'npx');
    assert.deepEqual(rebuilt?.args, ['-y', 'pkg']);
    assert.deepEqual(rebuilt?.env, { ROOT: '/tmp' });
    assert.equal(rebuilt?.wrapped, true);

    unwrapServer(db, 'cursor:fsTool');
    const restored = readJson(cursorPath).mcpServers.fsTool;
    assert.equal(restored.command, 'npx');
    assert.deepEqual(restored.args, ['-y', 'pkg']);
    assert.deepEqual(restored.env, { ROOT: '/tmp' });
    assert.equal(restored._mcpPulse, undefined);
  });

  it('lists backups and restores one over the current config', () => {
    scanAllClients(db);
    wrapServer(db, 'cursor:fsTool', '/fake/cli.js');

    const backups = listBackups();
    assert.ok(backups.length >= 1);
    assert.equal(backups[0].clientId, 'cursor');
    // Newest backup is the pre-wrap content
    assert.equal(readJson(cursorPath).mcpServers.fsTool.command, process.execPath);

    const result = restoreBackup(backups[0].file);
    assert.equal(result.configPath, cursorPath);
    assert.ok(result.safetyBackup, 'the restore itself is backed up');
    assert.equal(readJson(cursorPath).mcpServers.fsTool.command, 'npx');
  });

  it('reports a healthy setup through doctor', () => {
    scanAllClients(db);
    wrapServer(db, 'cursor:fsTool', '/fake/cli.js');

    const report = runDoctor(db);
    const failures = report.checks.filter((check) => check.status === 'fail');
    assert.deepEqual(failures, []);
    assert.equal(report.ok, true);
    assert.ok(report.checks.length >= 5);
  });
});

describe('Regressions: optimizer ignores unmeasurable servers', () => {
  let tmpDir: string;
  let db: PulseDb;

  beforeEach(() => {
    tmpDir = makeTmpDir('mcp-pulse-opt-');
    process.env.MCP_PULSE_HOME = path.join(tmpDir, 'pulse-home');
    db = new PulseDb(path.join(tmpDir, 'pulse.db'));
  });

  afterEach(() => {
    db.close();
    delete process.env.MCP_PULSE_HOME;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('never proposes disabling unwrapped stdio or remote servers', () => {
    const base = {
      clientId: 'cursor',
      configPath: path.join(tmpDir, 'c.json'),
      env: {},
      rawConfig: {},
      enabled: true,
    };
    db.upsertServer({
      ...base,
      id: 'cursor:unwrapped',
      serverName: 'unwrapped',
      transport: 'stdio',
      command: 'npx',
      args: [],
      url: null,
      wrapped: false,
    });
    db.upsertServer({
      ...base,
      id: 'cursor:remote',
      serverName: 'remote',
      transport: 'remote',
      command: null,
      args: [],
      url: 'https://example.test/mcp',
      wrapped: false,
    });
    db.upsertServer({
      ...base,
      id: 'cursor:wrapped',
      serverName: 'wrapped',
      transport: 'stdio',
      command: 'npx',
      args: [],
      url: null,
      wrapped: true,
    });

    const now = Date.now() + 30 * DAY_MS;
    const preview = previewOptimization(db, { inactiveDays: 0, minFrecency: 0.25 }, now);
    assert.deepEqual(
      preview.candidates.map((c) => c.serverId),
      ['cursor:wrapped']
    );
    assert.equal(preview.unmeasuredCount, 2);
  });
});
