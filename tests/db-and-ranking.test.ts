import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { PulseDb } from '../dist/db.js';
import { applyOptimization, computeFrecency, previewOptimization, rankServers } from '../dist/ranking.js';

describe('DB & Frecency Ranking', () => {
  let tmpDir: string;
  let db: PulseDb;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pulse-db-'));
    process.env.MCP_PULSE_HOME = tmpDir;
    const clientCfg = path.join(tmpDir, 'cursor-mcp.json');
    fs.writeFileSync(
      clientCfg,
      JSON.stringify({
        mcpServers: {
          github: { command: 'npx', args: ['-y', 'server-github'] },
          heavyUnused: { command: 'docker', args: ['run', 'heavy-mcp'] },
          pinnedRare: { command: 'python', args: ['rare.py'] },
        },
      }),
      'utf8'
    );
    process.env.MCP_PULSE_CLIENTS_JSON = JSON.stringify({ cursor: clientCfg });
    db = new PulseDb(path.join(tmpDir, 'pulse.db'));

    db.upsertServer({
      id: 'cursor:github',
      clientId: 'cursor',
      serverName: 'github',
      configPath: clientCfg,
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'server-github'],
      env: {},
      url: null,
      rawConfig: { command: 'npx', args: ['-y', 'server-github'] },
      enabled: true,
      wrapped: true,
    });
    db.upsertServer({
      id: 'cursor:heavyUnused',
      clientId: 'cursor',
      serverName: 'heavyUnused',
      configPath: clientCfg,
      transport: 'stdio',
      command: 'docker',
      args: ['run', 'heavy-mcp'],
      env: {},
      url: null,
      rawConfig: { command: 'docker', args: ['run', 'heavy-mcp'] },
      enabled: true,
      wrapped: true,
    });
    db.upsertServer({
      id: 'cursor:pinnedRare',
      clientId: 'cursor',
      serverName: 'pinnedRare',
      configPath: clientCfg,
      transport: 'stdio',
      command: 'python',
      args: ['rare.py'],
      env: {},
      url: null,
      rawConfig: { command: 'python', args: ['rare.py'] },
      enabled: true,
      wrapped: true,
    });
    db.setServerFlags('cursor:pinnedRare', { pinned: true });
  });

  afterEach(() => {
    db.close();
    delete process.env.MCP_PULSE_HOME;
    delete process.env.MCP_PULSE_CLIENTS_JSON;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('weights recent calls higher than older calls in computeFrecency', () => {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const recentScore = computeFrecency(
      [
        {
          id: 1,
          serverId: 'a',
          clientId: 'cursor',
          method: 'tools/call',
          toolName: 't1',
          durationMs: 10,
          success: true,
          errorMsg: null,
          createdAt: now - 1000,
        },
      ],
      now
    );
    const oldScore = computeFrecency(
      [
        {
          id: 2,
          serverId: 'a',
          clientId: 'cursor',
          method: 'tools/call',
          toolName: 't1',
          durationMs: 10,
          success: true,
          errorMsg: null,
          createdAt: now - 14 * day,
        },
      ],
      now
    );
    assert.ok(recentScore > 0.99);
    assert.ok(Math.abs(oldScore - 0.25) < 0.01);
    assert.ok(recentScore > oldScore);
  });

  it('ranks most used server first and protects pinned servers during optimization', () => {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;

    for (let i = 0; i < 6; i++) {
      db.recordUsage({
        serverId: 'cursor:github',
        clientId: 'cursor',
        method: 'tools/call',
        toolName: 'search_code',
        durationMs: 42,
        createdAt: now - i * 3600_000,
      });
    }

    // heavyUnused had 1 call 25 days ago
    db.recordUsage({
      serverId: 'cursor:heavyUnused',
      clientId: 'cursor',
      method: 'tools/call',
      toolName: 'old_op',
      durationMs: 120,
      createdAt: now - 25 * day,
    });
    db.recordRamSample('cursor:heavyUnused', 9999, 240, 2);

    const ranked = rankServers(db, now);
    assert.equal(ranked[0].server.id, 'cursor:github');
    assert.equal(ranked[0].totalCalls, 6);
    assert.equal(ranked[0].topTools[0].toolName, 'search_code');

    const preview = previewOptimization(db, { inactiveDays: 14, minFrecency: 0.25 }, now);
    assert.equal(preview.candidates.length, 1);
    assert.equal(preview.candidates[0].serverId, 'cursor:heavyUnused');
    assert.equal(preview.totalRamSavedMb, 240);

    // Dry-run didn't disable yet
    assert.equal(db.getServer('cursor:heavyUnused')?.enabled, true);

    const applied = applyOptimization(db, preview);
    assert.deepEqual(applied.disabledIds, ['cursor:heavyUnused']);
    assert.equal(db.getServer('cursor:heavyUnused')?.enabled, false);
    assert.equal(db.getServer('cursor:pinnedRare')?.enabled, true);
  });

  it('honors inactiveDays grace period for newly tracked 0-call servers and detects dead PIDs as sleeping', () => {
    const now = Date.now();
    // Brand-new server (createdAt = now) with 0 calls should NOT be flagged when inactiveDays > 0
    const gracePreview = previewOptimization(db, { inactiveDays: 14, minFrecency: 0.25 }, now);
    assert.equal(gracePreview.candidates.length, 0);

    // Same server IS flagged when inactiveDays is 0 or after 14+ days
    const immediatePreview = previewOptimization(db, { inactiveDays: 0, minFrecency: 0.25 }, now);
    assert.ok(immediatePreview.candidates.some((c) => c.serverId === 'cursor:github'));

    const futurePreview = previewOptimization(
      db,
      { inactiveDays: 14, minFrecency: 0.25 },
      now + 15 * 24 * 60 * 60 * 1000
    );
    assert.ok(futurePreview.candidates.some((c) => c.serverId === 'cursor:github'));

    // Stale active_processes row with dead PID must report sleeping, not running
    db.upsertActiveProcess({
      serverId: 'cursor:github',
      proxyPid: 999999,
      childPid: 999998,
      state: 'running',
    });
    const ranked = rankServers(db, now);
    const github = ranked.find((r) => r.server.id === 'cursor:github')!;
    assert.equal(github.runtimeState, 'sleeping');
  });
});
