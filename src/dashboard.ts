import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  disableServer,
  enableServer,
  scanAllClients,
  unwrapServer,
  wrapServer,
} from './clients.js';
import type { PulseDb } from './db.js';
import {
  findAndCleanOrphanedProcesses,
  getProcessTreeUsage,
  isPidAlive,
  snapshotProcesses,
} from './process-monitor.js';
import { applyOptimization, previewOptimization, rankServers } from './ranking.js';
import type { ClientId, OptimizeOptions, PolicySettings } from './types.js';

export interface DashboardServerHandle {
  server: http.Server;
  port: number;
  url: string;
  close: () => Promise<void>;
}

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const MAX_BODY_BYTES = 1024 * 1024;

function resolveHtmlPath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(thisDir, 'ui', 'index.html'),
    path.resolve(thisDir, '..', 'src', 'ui', 'index.html'),
    path.resolve(thisDir, '..', 'dist', 'ui', 'index.html'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Could not locate dashboard index.html');
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Request body too large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

function validateSettingsPatch(body: unknown): Partial<PolicySettings> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Settings body must be a JSON object');
  }
  const raw = body as Record<string, unknown>;
  const patch: Partial<PolicySettings> = {};
  const numericFields: Array<
    'inactiveDays' | 'minFrecency' | 'idleSleepSec' | 'ramBudgetMb' | 'maxActiveServers'
  > = ['inactiveDays', 'minFrecency', 'idleSleepSec', 'ramBudgetMb', 'maxActiveServers'];

  for (const field of numericFields) {
    if (raw[field] !== undefined) {
      const val = raw[field];
      if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
        throw new HttpError(400, `${field} must be a non-negative finite number`);
      }
      patch[field] = val;
    }
  }

  if (raw.lazySpawn !== undefined) {
    if (typeof raw.lazySpawn !== 'boolean') {
      throw new HttpError(400, 'lazySpawn must be a boolean');
    }
    patch.lazySpawn = raw.lazySpawn;
  }

  return patch;
}

export function createDashboardApp(db: PulseDb): http.Server {
  const htmlPath = resolveHtmlPath();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = req.method ?? 'GET';

      if (method === 'GET' && pathname === '/') {
        const html = fs.readFileSync(htmlPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (method === 'GET' && pathname === '/api/overview') {
        const ranked = rankServers(db);
        const settings = db.getSettings();
        const preview = previewOptimization(db, {
          inactiveDays: settings.inactiveDays,
          minFrecency: settings.minFrecency,
        });

        let runningCount = 0;
        let sleepingCount = 0;
        let disabledCount = 0;
        let unwrappedCount = 0;
        let remoteCount = 0;
        let totalActiveRamMb = 0;
        let totalSavedRamMb = 0;
        let totalSavedTokens = 0;

        for (const item of ranked) {
          if (item.runtimeState === 'running') {
            runningCount++;
            totalActiveRamMb += item.ramMb;
          } else if (item.runtimeState === 'sleeping') {
            sleepingCount++;
            totalSavedRamMb += item.ramMb;
          } else if (item.runtimeState === 'disabled') {
            disabledCount++;
            totalSavedRamMb += item.ramMb;
            totalSavedTokens += item.estimatedTokens;
          } else if (item.runtimeState === 'unwrapped') {
            unwrappedCount++;
            totalActiveRamMb += item.ramMb;
          } else if (item.runtimeState === 'remote') {
            remoteCount++;
          }
        }

        const mostUsed = ranked.find((r) => r.totalCalls > 0) ?? null;

        sendJson(res, 200, {
          totalServers: ranked.length,
          runningCount,
          sleepingCount,
          disabledCount,
          unwrappedCount,
          remoteCount,
          totalActiveRamMb: Math.round(totalActiveRamMb * 10) / 10,
          totalSavedRamMb: Math.round(totalSavedRamMb * 10) / 10,
          totalSavedTokens,
          potentialRamSavingsMb: preview.totalRamSavedMb,
          potentialTokenSavings: preview.totalTokensSaved,
          pruneCandidateCount: preview.candidates.length,
          mostUsedServer: mostUsed
            ? {
                id: mostUsed.server.id,
                serverName: mostUsed.server.serverName,
                clientId: mostUsed.server.clientId,
                totalCalls: mostUsed.totalCalls,
                frecencyScore: mostUsed.frecencyScore,
              }
            : null,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/servers') {
        const ranked = rankServers(db);
        sendJson(res, 200, { servers: ranked });
        return;
      }

      if (method === 'POST' && pathname === '/api/scan') {
        const summary = scanAllClients(db);
        sendJson(res, 200, {
          clientsFound: summary.clientsFound,
          serverCount: summary.servers.length,
        });
        return;
      }

      const toolsMatch = pathname.match(/^\/api\/servers\/([^/]+)\/tools$/);
      if (method === 'GET' && toolsMatch) {
        const serverId = decodeURIComponent(toolsMatch[1]);
        const srv = db.getServer(serverId);
        if (!srv) {
          sendJson(res, 404, { error: 'Server not found' });
          return;
        }
        const tools = db.getToolBreakdown(serverId);
        let cachedToolSchemas: Array<{ name: string; description?: string }> = [];
        if (srv.cachedToolsJson) {
          try {
            const parsed = JSON.parse(srv.cachedToolsJson) as {
              tools?: Array<{ name: string; description?: string }>;
            };
            cachedToolSchemas = parsed.tools ?? [];
          } catch {
            // Ignore malformed cache
          }
        }
        sendJson(res, 200, { serverId, tools, cachedToolSchemas });
        return;
      }

      const actionMatch = pathname.match(
        /^\/api\/servers\/([^/]+)\/(enable|disable|pin|unpin|wrap|unwrap)$/
      );
      if (method === 'POST' && actionMatch) {
        const serverId = decodeURIComponent(actionMatch[1]);
        const action = actionMatch[2];
        const srv = db.getServer(serverId);
        if (!srv) {
          sendJson(res, 404, { error: 'Server not found' });
          return;
        }

        if (action === 'enable') enableServer(db, serverId);
        else if (action === 'disable') disableServer(db, serverId);
        else if (action === 'pin') db.setServerFlags(serverId, { pinned: true });
        else if (action === 'unpin') db.setServerFlags(serverId, { pinned: false });
        else if (action === 'wrap') wrapServer(db, serverId);
        else if (action === 'unwrap') unwrapServer(db, serverId);

        sendJson(res, 200, { ok: true, server: db.getServer(serverId) });
        return;
      }

      if (method === 'POST' && pathname === '/api/optimize/preview') {
        const body = await readJsonBody<Partial<OptimizeOptions>>(req);
        const settings = db.getSettings();
        const opts: OptimizeOptions = {
          inactiveDays: body.inactiveDays ?? settings.inactiveDays,
          minFrecency: body.minFrecency ?? settings.minFrecency,
          keepTop: body.keepTop,
          ramBudgetMb: body.ramBudgetMb,
          maxActiveServers: body.maxActiveServers,
          clientFilter: body.clientFilter as ClientId | undefined,
        };
        const preview = previewOptimization(db, opts);
        sendJson(res, 200, preview);
        return;
      }

      if (method === 'POST' && pathname === '/api/optimize/apply') {
        const body = await readJsonBody<Partial<OptimizeOptions>>(req);
        const settings = db.getSettings();
        const opts: OptimizeOptions = {
          inactiveDays: body.inactiveDays ?? settings.inactiveDays,
          minFrecency: body.minFrecency ?? settings.minFrecency,
          keepTop: body.keepTop,
          ramBudgetMb: body.ramBudgetMb,
          maxActiveServers: body.maxActiveServers,
          clientFilter: body.clientFilter as ClientId | undefined,
        };
        const preview = previewOptimization(db, opts);
        const applied = applyOptimization(db, preview);
        sendJson(res, 200, { ...applied, preview });
        return;
      }

      if (method === 'GET' && pathname === '/api/processes') {
        const active = db.listActiveProcesses();
        const snapshot = await snapshotProcesses();
        const enriched = await Promise.all(
          active.map(async (proc) => {
            const proxyAlive = isPidAlive(proc.proxyPid);
            const childAlive = proc.childPid ? isPidAlive(proc.childPid) : false;
            const tree =
              proc.childPid && childAlive
                ? await getProcessTreeUsage(proc.childPid, snapshot)
                : { totalRssMb: 0, processCount: 0, pids: [] };
            return {
              ...proc,
              proxyAlive,
              childAlive,
              orphan: !proxyAlive && childAlive,
              stale: !proxyAlive && !childAlive,
              tree,
            };
          })
        );
        sendJson(res, 200, { processes: enriched });
        return;
      }

      if (method === 'POST' && pathname === '/api/processes/clean') {
        const result = await findAndCleanOrphanedProcesses(db, false);
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/profiles') {
        sendJson(res, 200, { profiles: db.listProfiles() });
        return;
      }

      if (method === 'POST' && pathname === '/api/profiles') {
        const body = await readJsonBody<{
          name?: string;
          description?: string;
          serverIds?: string[];
        }>(req);
        if (!body.name || !body.name.trim()) {
          sendJson(res, 400, { error: 'Profile name is required' });
          return;
        }
        const serverIds = Array.isArray(body.serverIds)
          ? body.serverIds.map(String)
          : db
              .listServers()
              .filter((s) => s.enabled)
              .map((s) => s.id);
        const profile = db.saveProfile(body.name.trim(), serverIds, body.description ?? null);
        sendJson(res, 200, { profile });
        return;
      }

      const applyProfileMatch = pathname.match(/^\/api\/profiles\/([^/]+)\/apply$/);
      if (method === 'POST' && applyProfileMatch) {
        const name = decodeURIComponent(applyProfileMatch[1]);
        const profile = db.getProfile(name);
        if (!profile) {
          sendJson(res, 404, { error: 'Profile not found' });
          return;
        }
        const targetSet = new Set(profile.serverIds);
        const allServers = db.listServers();
        for (const srv of allServers) {
          if (targetSet.has(srv.id) && !srv.enabled) {
            enableServer(db, srv.id);
          } else if (!targetSet.has(srv.id) && srv.enabled && !srv.pinned) {
            disableServer(db, srv.id);
          }
        }
        sendJson(res, 200, { ok: true, profile });
        return;
      }

      const deleteProfileMatch = pathname.match(/^\/api\/profiles\/([^/]+)$/);
      if (method === 'DELETE' && deleteProfileMatch) {
        const name = decodeURIComponent(deleteProfileMatch[1]);
        const deleted = db.deleteProfile(name);
        sendJson(res, deleted ? 200 : 404, { deleted });
        return;
      }

      if (method === 'GET' && pathname === '/api/settings') {
        sendJson(res, 200, { settings: db.getSettings() });
        return;
      }

      if (method === 'PUT' && pathname === '/api/settings') {
        const body = await readJsonBody<unknown>(req);
        const validated = validateSettingsPatch(body);
        const updated = db.updateSettings(validated);
        sendJson(res, 200, { settings: updated });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: message });
    }
  });

  return server;
}

export async function startDashboardServer(
  db: PulseDb,
  port = 4747
): Promise<DashboardServerHandle> {
  const server = createDashboardApp(db);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const url = `http://127.0.0.1:${actualPort}`;

  return {
    server,
    port: actualPort,
    url,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
