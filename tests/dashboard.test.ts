import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { scanAllClients } from '../dist/clients.js';
import { startDashboardServer, type DashboardServerHandle } from '../dist/dashboard.js';
import { PulseDb } from '../dist/db.js';

describe('Dashboard HTTP API', () => {
  let tmpDir: string;
  let db: PulseDb;
  let handle: DashboardServerHandle;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pulse-dash-'));
    process.env.MCP_PULSE_HOME = path.join(tmpDir, 'pulse-home');
    const cursorCfg = path.join(tmpDir, 'cursor.json');
    fs.writeFileSync(
      cursorCfg,
      JSON.stringify({
        mcpServers: {
          alpha: { command: 'npx', args: ['-y', 'alpha'] },
          beta: { command: 'npx', args: ['-y', 'beta'] },
        },
      }),
      'utf8'
    );
    process.env.MCP_PULSE_CLIENTS_JSON = JSON.stringify({ cursor: cursorCfg });

    db = new PulseDb();
    scanAllClients(db);
    db.recordUsage({
      serverId: 'cursor:alpha',
      clientId: 'cursor',
      method: 'tools/call',
      toolName: 'alpha_run',
      durationMs: 25,
    });

    handle = await startDashboardServer(db, 0);
  });

  afterEach(async () => {
    await handle.close();
    db.close();
    delete process.env.MCP_PULSE_HOME;
    delete process.env.MCP_PULSE_CLIENTS_JSON;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves UI HTML and JSON overview, servers, pin/disable, optimize preview, and profiles', async () => {
    const htmlRes = await fetch(`${handle.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('MCP Pulse'));

    const overviewRes = await fetch(`${handle.url}/api/overview`);
    const overview = (await overviewRes.json()) as {
      totalServers: number;
      mostUsedServer: { id: string } | null;
    };
    assert.equal(overview.totalServers, 2);
    assert.equal(overview.mostUsedServer?.id, 'cursor:alpha');

    // Pin alpha
    const pinRes = await fetch(`${handle.url}/api/servers/${encodeURIComponent('cursor:alpha')}/pin`, {
      method: 'POST',
    });
    assert.equal(pinRes.status, 200);

    // Optimize preview should target beta (unused) and keep pinned alpha
    const prevRes = await fetch(`${handle.url}/api/optimize/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inactiveDays: 0, minFrecency: 0.25 }),
    });
    const prev = (await prevRes.json()) as { candidates: Array<{ serverId: string }> };
    assert.equal(prev.candidates.length, 1);
    assert.equal(prev.candidates[0].serverId, 'cursor:beta');

    // Save & list profiles
    const profRes = await fetch(`${handle.url}/api/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'focused', serverIds: ['cursor:alpha'] }),
    });
    assert.equal(profRes.status, 200);

    const applyRes = await fetch(`${handle.url}/api/profiles/focused/apply`, { method: 'POST' });
    assert.equal(applyRes.status, 200);
    assert.equal(db.getServer('cursor:alpha')?.enabled, true);
    assert.equal(db.getServer('cursor:beta')?.enabled, false);
  });

  it('returns mostUsedServer=null when 0 calls exist, validates JSON/settings, and avoids inline onclick', async () => {
    const htmlRes = await fetch(`${handle.url}/`);
    const html = await htmlRes.text();
    assert.equal(html.includes('onclick='), false);
    assert.ok(html.includes("replace(/'/g, '&#39;')"));

    // Fresh DB with 0 usage events
    const emptyTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pulse-dash-empty-'));
    const emptyDb = new PulseDb(path.join(emptyTmp, 'pulse.db'));
    emptyDb.upsertServer({
      id: 'cursor:idleOne',
      clientId: 'cursor',
      serverName: 'idleOne',
      configPath: path.join(emptyTmp, 'cursor.json'),
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'idleOne'],
      env: {},
      url: null,
      rawConfig: { command: 'npx', args: ['-y', 'idleOne'] },
      enabled: true,
      wrapped: true,
    });
    const emptyHandle = await startDashboardServer(emptyDb, 0);
    try {
      const ovRes = await fetch(`${emptyHandle.url}/api/overview`);
      const ov = (await ovRes.json()) as { mostUsedServer: unknown };
      assert.equal(ov.mostUsedServer, null);
    } finally {
      await emptyHandle.close();
      emptyDb.close();
      fs.rmSync(emptyTmp, { recursive: true, force: true });
    }

    // Malformed JSON returns 400
    const badJsonRes = await fetch(`${handle.url}/api/optimize/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    assert.equal(badJsonRes.status, 400);

    // Explicit empty serverIds: [] saves empty profile
    const emptyProfRes = await fetch(`${handle.url}/api/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'zero-servers', serverIds: [] }),
    });
    assert.equal(emptyProfRes.status, 200);
    const emptyProfData = (await emptyProfRes.json()) as { profile: { serverIds: string[] } };
    assert.deepEqual(emptyProfData.profile.serverIds, []);

    // Invalid settings return 400
    const badSettingsRes = await fetch(`${handle.url}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inactiveDays: -5 }),
    });
    assert.equal(badSettingsRes.status, 400);
  });
});
