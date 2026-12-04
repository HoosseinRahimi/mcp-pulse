import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanAllClients, wrapServer } from '../dist/clients.js';
import { PulseDb } from '../dist/db.js';
import { isPidAlive } from '../dist/process-monitor.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER_PATH = path.resolve(__dirname, 'fixtures', 'mock-mcp-server.mjs');
const HTTP_FIXTURE_PATH = path.resolve(__dirname, 'fixtures', 'mock-http-mcp-server.mjs');
const CLI_DIST_PATH = path.resolve(__dirname, '..', 'dist', 'cli.js');

function countBoots(logPath: string): number {
  try {
    return fs
      .readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean).length;
  } catch {
    return 0;
  }
}

function createJsonRpcClient(proc: ChildProcessWithoutNullStreams) {
  let buffer = '';
  const waiters = new Map<string, (msg: Record<string, unknown>) => void>();

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, '').trim();
      buffer = buffer.slice(idx + 1);
      if (line) {
        const msg = JSON.parse(line) as Record<string, unknown>;
        const key = String(msg.id ?? '');
        const resolve = waiters.get(key);
        if (resolve) {
          waiters.delete(key);
          resolve(msg);
        }
      }
      idx = buffer.indexOf('\n');
    }
  });

  return {
    request(id: number, method: string, params?: unknown): Promise<Record<string, unknown>> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(String(id));
          reject(new Error(`Timeout waiting for ${method} (id=${id})`));
        }, 8000);
        waiters.set(String(id), (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    notify(method: string, params?: unknown): void {
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    },
    async close(): Promise<void> {
      proc.stdin.end();
      await new Promise<void>((resolve) => {
        proc.once('exit', () => resolve());
        setTimeout(() => {
          proc.kill();
          resolve();
        }, 1500);
      });
    },
  };
}

describe('Transparent Stdio Proxy (Cold Cache, Warm Lazy-Spawn, Idle Auto-Sleep)', () => {
  let tmpDir: string;
  let pulseHome: string;
  let bootLogPath: string;
  let db: PulseDb;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pulse-proxy-'));
    pulseHome = path.join(tmpDir, 'pulse-home');
    bootLogPath = path.join(tmpDir, 'mock-boots.log');
    process.env.MCP_PULSE_HOME = pulseHome;
    db = new PulseDb(path.join(pulseHome, 'pulse.db'));

    db.upsertServer({
      id: 'cursor:mock',
      clientId: 'cursor',
      serverName: 'mock',
      configPath: path.join(tmpDir, 'cursor.json'),
      transport: 'stdio',
      command: process.execPath,
      args: [MOCK_SERVER_PATH],
      env: { MOCK_BOOT_LOG: bootLogPath },
      url: null,
      rawConfig: { command: process.execPath, args: [MOCK_SERVER_PATH] },
      enabled: true,
      wrapped: true,
      idleTimeoutSec: 1,
    });
    db.close();
  });

  afterEach(() => {
    delete process.env.MCP_PULSE_HOME;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('caches schemas on cold start, lazy-spawns on warm start, tracks calls, and sleeps on idle', async () => {
    // 1. Cold start: spawns child, caches init + tools/list, records usage, then sleeps after idle timeout
    const proxy1 = spawn(
      process.execPath,
      [CLI_DIST_PATH, 'proxy', '--server-id', 'cursor:mock', '--idle-timeout', '1'],
      { env: { ...process.env, MCP_PULSE_HOME: pulseHome }, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const client1 = createJsonRpcClient(proxy1);

    const init1 = await client1.request(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0' },
    });
    assert.ok((init1.result as { serverInfo: { name: string } }).serverInfo.name === 'mock-mcp-server');
    client1.notify('notifications/initialized');

    const tools1 = await client1.request(2, 'tools/list');
    assert.equal((tools1.result as { tools: unknown[] }).tools.length, 2);

    const call1 = await client1.request(3, 'tools/call', {
      name: 'echo_tool',
      arguments: { text: 'hello' },
    });
    const payload1 = JSON.parse(
      (call1.result as { content: Array<{ text: string }> }).content[0].text
    ) as { echo: string; pid: number };
    assert.equal(payload1.echo, 'hello');
    const firstChildPid = payload1.pid;
    assert.ok(isPidAlive(firstChildPid));

    // Wait for idle auto-sleep (idleTimeoutSec = 1s)
    await new Promise((r) => setTimeout(r, 1800));
    assert.equal(isPidAlive(firstChildPid), false, 'child should sleep after 1s idle');

    // Calling again transparently respawns a new child process
    const call2 = await client1.request(4, 'tools/call', {
      name: 'sum_numbers',
      arguments: { a: 7, b: 8 },
    });
    assert.equal((call2.result as { content: Array<{ text: string }> }).content[0].text, '15');

    await client1.close();

    // Verify DB captured usage + token estimate + caches
    const checkDb = new PulseDb(path.join(pulseHome, 'pulse.db'));
    const srv = checkDb.getServer('cursor:mock')!;
    assert.ok(srv.cachedInitJson);
    assert.ok(srv.cachedToolsJson);
    assert.ok((srv.estimatedTokens ?? 0) > 10);
    const events = checkDb.getUsageEvents('cursor:mock');
    assert.equal(events.length, 2);
    checkDb.close();

    // 2. Warm lazy-spawn: new proxy instance serves initialize + tools/list with ZERO child spawns
    const bootsBeforeWarm = fs.readFileSync(bootLogPath, 'utf8').trim().split('\n').filter(Boolean).length;
    assert.equal(bootsBeforeWarm, 2);

    const proxy2 = spawn(
      process.execPath,
      [CLI_DIST_PATH, 'proxy', '--server-id', 'cursor:mock', '--idle-timeout', '5'],
      { env: { ...process.env, MCP_PULSE_HOME: pulseHome }, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const client2 = createJsonRpcClient(proxy2);

    const init2 = await client2.request(10, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0' },
    });
    assert.ok(init2.result);
    client2.notify('notifications/initialized');

    const tools2 = await client2.request(11, 'tools/list');
    assert.equal((tools2.result as { tools: unknown[] }).tools.length, 2);

    const bootsDuringWarmCache = fs
      .readFileSync(bootLogPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean).length;
    assert.equal(
      bootsDuringWarmCache,
      2,
      'Child process must NOT spawn during cached initialize + tools/list'
    );

    // First tools/call wakes the child lazily
    const call3 = await client2.request(12, 'tools/call', {
      name: 'echo_tool',
      arguments: { text: 'lazy-awake' },
    });
    const payload3 = JSON.parse(
      (call3.result as { content: Array<{ text: string }> }).content[0].text
    ) as { echo: string; pid: number };
    assert.equal(payload3.echo, 'lazy-awake');

    const bootsAfterCall = fs
      .readFileSync(bootLogPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean).length;
    assert.equal(bootsAfterCall, 3, 'Child process should spawn on first tools/call');

    await client2.close();
  });

  it('returns a JSON-RPC error instead of crashing when the child command fails to spawn', async () => {
    const checkDb = new PulseDb(path.join(pulseHome, 'pulse.db'));
    checkDb.upsertServer({
      id: 'cursor:broken',
      clientId: 'cursor',
      serverName: 'broken',
      configPath: path.join(tmpDir, 'cursor.json'),
      transport: 'stdio',
      command: path.join(tmpDir, 'does-not-exist-binary.exe'),
      args: [],
      env: {},
      url: null,
      rawConfig: { command: 'does-not-exist-binary.exe', args: [] },
      enabled: true,
      wrapped: true,
      idleTimeoutSec: 5,
    });
    checkDb.close();

    const proxyBroken = spawn(
      process.execPath,
      [CLI_DIST_PATH, 'proxy', '--server-id', 'cursor:broken'],
      { env: { ...process.env, MCP_PULSE_HOME: pulseHome }, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const clientBroken = createJsonRpcClient(proxyBroken);

    const initResp = await clientBroken.request(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0' },
    });
    assert.ok(initResp.error);
    assert.equal((initResp.error as { code: number }).code, -32000);

    await clientBroken.close();
  });

  it('honours settings.lazySpawn=false from the database', async () => {
    // Warm the cache so a lazy proxy would answer from it without spawning
    const warmProxy = spawn(
      process.execPath,
      [CLI_DIST_PATH, 'proxy', '--server-id', 'cursor:mock', '--idle-timeout', '2'],
      { env: { ...process.env, MCP_PULSE_HOME: pulseHome }, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const warmClient = createJsonRpcClient(warmProxy);
    await warmClient.request(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0' },
    });
    warmClient.notify('notifications/initialized');
    await warmClient.request(2, 'tools/list');
    await warmClient.close();

    const bootsBefore = countBoots(bootLogPath);
    assert.ok(bootsBefore >= 1);

    const settingsDb = new PulseDb(path.join(pulseHome, 'pulse.db'));
    settingsDb.updateSettings({ lazySpawn: false });
    settingsDb.close();

    const strictProxy = spawn(
      process.execPath,
      [CLI_DIST_PATH, 'proxy', '--server-id', 'cursor:mock', '--idle-timeout', '2'],
      { env: { ...process.env, MCP_PULSE_HOME: pulseHome }, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const strictClient = createJsonRpcClient(strictProxy);
    const init = await strictClient.request(10, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0' },
    });
    assert.ok(init.result);
    assert.equal(
      countBoots(bootLogPath),
      bootsBefore + 1,
      'lazySpawn=false must spawn the child for initialize instead of serving the cache'
    );
    await strictClient.close();
  });

  it('relays a remote MCP server over HTTP and records its usage', async () => {
    const httpServer = spawn(process.execPath, [HTTP_FIXTURE_PATH], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const port = await new Promise<number>((resolve, reject) => {
      let buffer = '';
      httpServer.stdout.setEncoding('utf8');
      httpServer.stdout.on('data', (chunk: string) => {
        buffer += chunk;
        const match = buffer.match(/PORT:(\d+)/);
        if (match) resolve(Number(match[1]));
      });
      httpServer.once('error', reject);
      setTimeout(() => reject(new Error('mock HTTP server did not start')), 5000);
    });

    const remoteCfg = path.join(tmpDir, 'cursor-remote.json');
    fs.writeFileSync(
      remoteCfg,
      JSON.stringify({ mcpServers: { remoteMock: { url: `http://127.0.0.1:${port}` } } }),
      'utf8'
    );
    process.env.MCP_PULSE_CLIENTS_JSON = JSON.stringify({ cursor: remoteCfg });

    const dbPath = path.join(pulseHome, 'pulse.db');
    const setupDb = new PulseDb(dbPath);
    scanAllClients(setupDb);
    const wrapped = wrapServer(setupDb, 'cursor:remoteMock', CLI_DIST_PATH);
    assert.equal(wrapped.wrapped, true);
    setupDb.close();

    const proxy = spawn(process.execPath, [CLI_DIST_PATH, 'proxy', '--server-id', 'cursor:remoteMock'], {
      env: { ...process.env, MCP_PULSE_HOME: pulseHome },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const client = createJsonRpcClient(proxy);

    const init = await client.request(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0' },
    });
    assert.equal(
      (init.result as { serverInfo: { name: string } }).serverInfo.name,
      'mock-http-mcp-server'
    );
    client.notify('notifications/initialized');

    const call = await client.request(2, 'tools/call', {
      name: 'http_echo',
      arguments: { text: 'hi' },
    });
    assert.equal(
      (call.result as { content: Array<{ text: string }> }).content[0].text,
      'http-echo:hi:http_echo'
    );

    await client.close();
    httpServer.kill();
    delete process.env.MCP_PULSE_CLIENTS_JSON;

    const checkDb = new PulseDb(dbPath);
    const events = checkDb.getUsageEvents('cursor:remoteMock');
    assert.equal(events.length, 1);
    assert.equal(events[0].method, 'tools/call');
    assert.equal(events[0].success, true);
    checkDb.close();
  });
});
