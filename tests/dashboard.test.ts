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

  const authedFetch = (
    base: DashboardServerHandle,
    pathname: string,
    init: RequestInit = {}
  ): Promise<Response> =>
    fetch(`${base.url}${pathname}`, {
      ...init,
      headers: { 'X-Pulse-Token': base.token, ...(init.headers ?? {}) },
    });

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
    const htmlRes = await authedFetch(handle, '/');
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('MCP Pulse'));

    const overviewRes = await authedFetch(handle, '/api/overview');
    const overview = (await overviewRes.json()) as {
      totalServers: number;
      mostUsedServer: { id: string } | null;
    };
    assert.equal(overview.totalServers, 2);
    assert.equal(overview.mostUsedServer?.id, 'cursor:alpha');

    // Pin alpha
    const pinRes = await authedFetch(handle, `/api/servers/${encodeURIComponent('cursor:alpha')}/pin`, {
      method: 'POST',
    });
    assert.equal(pinRes.status, 200);

    // Optimize preview should target beta (unused) and keep pinned alpha.
    // Both servers are unwrapped here, so neither is measurable and nothing is proposed.
    const prevRes = await authedFetch(handle, '/api/optimize/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inactiveDays: 0, minFrecency: 0.25 }),
    });
    const prev = (await prevRes.json()) as {
      candidates: Array<{ serverId: string }>;
      unmeasuredCount: number;
    };
    assert.equal(prev.candidates.length, 0);
    assert.equal(prev.unmeasuredCount, 2);

    // Once beta is wrapped (and therefore observable), it becomes a candidate
    db.setServerFlags('cursor:beta', { wrapped: true });
    const wrappedPrevRes = await authedFetch(handle, '/api/optimize/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inactiveDays: 0, minFrecency: 0.25 }),
    });
    const wrappedPrev = (await wrappedPrevRes.json()) as { candidates: Array<{ serverId: string }> };
    assert.deepEqual(
      wrappedPrev.candidates.map((c) => c.serverId),
      ['cursor:beta']
    );

    // Save & list profiles
    const profRes = await authedFetch(handle, '/api/profiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'focused', serverIds: ['cursor:alpha'] }),
    });
    assert.equal(profRes.status, 200);

    const applyRes = await authedFetch(handle, '/api/profiles/focused/apply', { method: 'POST' });
    assert.equal(applyRes.status, 200);
    assert.equal(db.getServer('cursor:alpha')?.enabled, true);
    assert.equal(db.getServer('cursor:beta')?.enabled, false);
  });

  it('rejects requests without the access token', async () => {
    const noToken = await fetch(`${handle.url}/api/overview`);
    assert.equal(noToken.status, 401);

    const wrongToken = await fetch(`${handle.url}/api/overview`, {
      headers: { 'X-Pulse-Token': 'not-the-token' },
    });
    assert.equal(wrongToken.status, 401);

    const unauthenticatedHtml = await fetch(`${handle.url}/`);
    assert.equal(unauthenticatedHtml.status, 401);

    // Mutating routes are guarded as well
    const noTokenApply = await fetch(`${handle.url}/api/optimize/apply`, { method: 'POST', body: '{}' });
    assert.equal(noTokenApply.status, 401);

    // The token may also travel in the query string (that is how the browser opens it)
    const queryToken = await fetch(`${handle.url}/?token=${encodeURIComponent(handle.token)}`);
    assert.equal(queryToken.status, 200);
    assert.ok(handle.openUrl.includes(handle.token));
  });

  it('rejects cross-site requests and sends hardening headers', async () => {
    const crossSite = await fetch(`${handle.url}/api/overview`, {
      headers: { 'X-Pulse-Token': handle.token, Origin: 'https://evil.example' },
    });
    assert.equal(crossSite.status, 403);

    const htmlRes = await authedFetch(handle, '/');
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
  });

  it('returns mostUsedServer=null when 0 calls exist, validates JSON/settings, and avoids inline onclick', async () => {
    const htmlRes = await authedFetch(handle, '/');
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
      const ovRes = await authedFetch(emptyHandle, '/api/overview');
      const ov = (await ovRes.json()) as { mostUsedServer: unknown };
      assert.equal(ov.mostUsedServer, null);
    } finally {
      await emptyHandle.close();
      emptyDb.close();
      fs.rmSync(emptyTmp, { recursive: true, force: true });
    }

    // Malformed JSON returns 400
    const badJsonRes = await authedFetch(handle, '/api/optimize/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    assert.equal(badJsonRes.status, 400);

    // Explicit empty serverIds: [] saves empty profile
    const emptyProfRes = await authedFetch(handle, '/api/profiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'zero-servers', serverIds: [] }),
    });
    assert.equal(emptyProfRes.status, 200);
    const emptyProfData = (await emptyProfRes.json()) as { profile: { serverIds: string[] } };
    assert.deepEqual(emptyProfData.profile.serverIds, []);

    // Invalid settings return 400
    const badSettingsRes = await authedFetch(handle, '/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inactiveDays: -5 }),
    });
    assert.equal(badSettingsRes.status, 400);
  });
});
