import fs from 'node:fs';
import { PulseDb } from './db.js';
import { getDbPath, getServerLogPath } from './paths.js';
import { getProcessTreeUsage } from './process-monitor.js';
import { StdioTransport } from './stdio-transport.js';
import { estimateSchemaTokens } from './tokens.js';

export interface RunProxyOptions {
  serverId: string;
  idleTimeoutSec?: number;
  lazy?: boolean;
  dbPath?: string;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingClientRequest {
  id: string | number;
  method: string;
  toolName: string | null;
  startedAt: number;
  onSettled?: (msg: JsonRpcMessage) => void;
  onFailed?: (err: Error) => void;
}

const TRACKED_USAGE_METHODS = new Set(['tools/call', 'resources/read', 'prompts/get']);

/** Internal request ids are never forwarded to the client. */
const INTERNAL_REQUEST_PREFIX = '__pulse_init_';

function safeParseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function runStdioProxy(options: RunProxyOptions): Promise<void> {
  const dbPath = options.dbPath ?? getDbPath();
  const db = new PulseDb(dbPath);
  const server = db.getServer(options.serverId);

  if (!server) {
    db.close();
    throw new Error(
      `Server not found in mcp-pulse database: ${options.serverId}. Run "mcp-pulse scan" to rebuild it (wrapped configs keep their original command).`
    );
  }
  if (!server.command) {
    db.close();
    throw new Error(`Server ${options.serverId} has no stdio command configured`);
  }

  const settings = db.getSettings();
  const lazy = options.lazy ?? settings.lazySpawn;
  const idleTimeoutSec = options.idleTimeoutSec ?? server.idleTimeoutSec ?? settings.idleSleepSec;
  const charsPerToken = settings.charsPerToken;
  const logPath = getServerLogPath(server.id);

  const log = (level: string, message: string): void => {
    const line = `[${new Date().toISOString()}] [${level}] ${message}\n`;
    try {
      fs.appendFileSync(logPath, line, 'utf8');
    } catch {
      // Ignore logging errors
    }
    if (process.env.MCP_PULSE_DEBUG === '1') {
      process.stderr.write(line);
    }
  };

  let transport: StdioTransport | null = null;
  let childReady = false;
  let childReadyPromise: Promise<void> | null = null;
  let sleepPromise: Promise<void> | null = null;
  let shuttingDown = false;
  let dbClosed = false;
  let internalSeq = 0;
  let lastActivityAt = Date.now();
  let clientInitParams: Record<string, unknown> | null = null;

  const pendingClientRequests = new Map<string, PendingClientRequest>();
  const pendingInternalRequests = new Map<
    string,
    { resolve: (msg: JsonRpcMessage) => void; reject: (err: Error) => void }
  >();

  const safeDbWrite = (fn: () => void): void => {
    if (shuttingDown || dbClosed) return;
    try {
      fn();
    } catch (err) {
      log('WARN', `DB write skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  safeDbWrite(() => {
    db.upsertActiveProcess({
      serverId: server.id,
      proxyPid: process.pid,
      childPid: null,
      state: 'sleeping',
      lastActivityAt,
    });
  });

  const writeToClient = (msg: JsonRpcMessage): void => {
    process.stdout.write(JSON.stringify(msg) + '\n');
  };

  const writeToChild = (msg: JsonRpcMessage): void => {
    if (!transport) {
      throw new Error('MCP child process stdin is not writable');
    }
    transport.write(msg);
  };

  const sampleRamNow = async (): Promise<void> => {
    const current = transport;
    if (shuttingDown || dbClosed || !current || !childReady) return;
    const pid = current.pid;
    if (!pid) return;
    try {
      const info = await getProcessTreeUsage(pid);
      if (shuttingDown || dbClosed || transport !== current || !childReady) return;
      if (info.processCount > 0) {
        safeDbWrite(() => {
          db.recordRamSample(server.id, pid, info.totalRssMb, info.processCount);
        });
      }
    } catch {
      // Ignore transient sampling errors
    }
  };

  const failPendingRequests = (reason: string, err: Error): void => {
    for (const [idKey, waiter] of pendingInternalRequests.entries()) {
      pendingInternalRequests.delete(idKey);
      waiter.reject(err);
    }

    for (const [idKey, pending] of pendingClientRequests.entries()) {
      pendingClientRequests.delete(idKey);
      if (TRACKED_USAGE_METHODS.has(pending.method)) {
        safeDbWrite(() => {
          db.recordUsage({
            serverId: server.id,
            clientId: server.clientId,
            method: pending.method,
            toolName: pending.toolName,
            durationMs: Date.now() - pending.startedAt,
            success: false,
            errorMsg: reason,
          });
        });
      }
      pending.onFailed?.(err);
      writeToClient({
        jsonrpc: '2.0',
        id: pending.id,
        error: {
          code: -32000,
          message: reason,
        },
      });
    }
  };


  const sleepChild = async (reason: string): Promise<void> => {
    if (sleepPromise) {
      await sleepPromise;
      return;
    }
    const target = transport;
    if (!target) return;

    sleepPromise = (async () => {
      childReady = false;
      childReadyPromise = null;
      transport = null;

      log('INFO', `Sleeping child process (${reason}), pid=${target.pid ?? 'unknown'}`);
      await target.stop();

      if (!shuttingDown && !dbClosed) {
        safeDbWrite(() => {
          db.upsertActiveProcess({
            serverId: server.id,
            proxyPid: process.pid,
            childPid: null,
            state: 'sleeping',
            lastActivityAt,
          });
        });
      }
    })().finally(() => {
      sleepPromise = null;
    });

    await sleepPromise;
  };

  const handleChildMessage = (msg: JsonRpcMessage): void => {
    const idKey = msg.id !== undefined && msg.id !== null ? String(msg.id) : null;

    if (idKey && pendingInternalRequests.has(idKey)) {
      const waiter = pendingInternalRequests.get(idKey)!;
      pendingInternalRequests.delete(idKey);
      waiter.resolve(msg);
      return;
    }

    // A response to an internal handshake request that is no longer awaited (for
    // example after a failed spawn) belongs to the proxy, not to the client.
    if (idKey && idKey.startsWith(INTERNAL_REQUEST_PREFIX)) {
      log('WARN', `Dropping late internal response ${idKey}`);
      return;
    }

    if (idKey && pendingClientRequests.has(idKey)) {
      const pending = pendingClientRequests.get(idKey)!;
      pendingClientRequests.delete(idKey);
      lastActivityAt = Date.now();

      const durationMs = Date.now() - pending.startedAt;

      if (pending.method === 'initialize' && msg.result && !msg.error) {
        safeDbWrite(() => {
          db.updateServerCache(server.id, {
            cachedInitJson: JSON.stringify(msg.result),
          });
        });
      } else if (pending.method === 'tools/list' && msg.result && !msg.error) {
        const resultJson = JSON.stringify(msg.result);
        const estimatedTokens = estimateSchemaTokens(resultJson, charsPerToken);
        safeDbWrite(() => {
          db.updateServerCache(server.id, {
            cachedToolsJson: resultJson,
            estimatedTokens,
          });
        });
      }

      if (TRACKED_USAGE_METHODS.has(pending.method)) {
        safeDbWrite(() => {
          db.recordUsage({
            serverId: server.id,
            clientId: server.clientId,
            method: pending.method,
            toolName: pending.toolName,
            durationMs,
            success: !msg.error,
            errorMsg: msg.error?.message ?? null,
          });
        });
      }

      pending.onSettled?.(msg);

      safeDbWrite(() => {
        db.upsertActiveProcess({
          serverId: server.id,
          proxyPid: process.pid,
          childPid: transport?.pid ?? null,
          state: childReady ? 'running' : 'sleeping',
          lastActivityAt,
        });
      });

      writeToClient(msg);
      return;
    }

    // Server-initiated notification or unmatched message
    writeToClient(msg);
  };

  const spawnTransport = (
    cmd: string,
    args: string[],
    mergedEnv: NodeJS.ProcessEnv
  ): StdioTransport => {
    safeDbWrite(() => {
      db.upsertActiveProcess({
        serverId: server.id,
        proxyPid: process.pid,
        childPid: null,
        state: 'starting',
        lastActivityAt: Date.now(),
      });
    });

    const spawned = new StdioTransport({
      command: cmd,
      args,
      env: mergedEnv,
      log,
      onMessage: (message) => handleChildMessage(message as JsonRpcMessage),
      onError: (err) => {
        const reason = `Failed to spawn MCP server "${cmd}": ${err.message}`;
        log('ERROR', reason);
        const wasCurrent = transport === spawned;
        if (wasCurrent) {
          transport = null;
          childReady = false;
          childReadyPromise = null;
          // A superseded child owns no pending requests; failing them here would
          // break the requests of the child that replaced it.
          failPendingRequests(reason, err);
        }
        if (!shuttingDown && !dbClosed && wasCurrent) {
          safeDbWrite(() => {
            db.upsertActiveProcess({
              serverId: server.id,
              proxyPid: process.pid,
              childPid: null,
              state: 'sleeping',
              lastActivityAt,
            });
          });
        }
      },
      onExit: (info) => {
        const wasCurrent = transport === spawned;
        const wasIntentional = info.intentional || shuttingDown;
        log(
          wasIntentional ? 'INFO' : 'WARN',
          `Child exited code=${String(info.code)} signal=${String(info.signal)} intentional=${String(wasIntentional)} current=${String(wasCurrent)}`
        );

        if (!wasCurrent) {
          // A superseded (sleeping or abandoned) child finished stopping. Its
          // pending requests belong to whoever replaced it and are left alone.
          if (!wasIntentional) {
            log('WARN', 'Superseded child exited unexpectedly; leaving current child state intact');
          }
          return;
        }

        transport = null;
        childReady = false;
        childReadyPromise = null;

        if (wasIntentional) {
          for (const [idKey, waiter] of pendingInternalRequests.entries()) {
            pendingInternalRequests.delete(idKey);
            waiter.reject(new Error(`MCP child stopped during handshake (code=${String(info.code)})`));
          }
        } else {
          const reason = `MCP server exited unexpectedly (code=${String(info.code)})`;
          failPendingRequests(reason, new Error(reason));
        }

        if (!shuttingDown && !dbClosed) {
          safeDbWrite(() => {
            db.upsertActiveProcess({
              serverId: server.id,
              proxyPid: process.pid,
              childPid: null,
              state: 'sleeping',
              lastActivityAt,
            });
          });
        }
      },
    });

    transport = spawned;
    return spawned;
  };

  const spawnAndInitializeChild = async (): Promise<void> => {
    const latestServer = db.getServer(server.id) ?? server;
    const cmd = latestServer.command!;
    const args = latestServer.args;
    const mergedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...latestServer.env,
    };

    const spawned = spawnTransport(cmd, args, mergedEnv);

    // Perform internal MCP initialize handshake
    const initId = `${INTERNAL_REQUEST_PREFIX}${++internalSeq}`;
    const initParams = clientInitParams ?? {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'mcp-pulse-proxy', version: '0.1.1' },
    };

    const initResponse = await new Promise<JsonRpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingInternalRequests.delete(initId);
        reject(new Error('Timed out waiting for child initialize response'));
      }, 30_000);

      pendingInternalRequests.set(initId, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      try {
        spawned.write({
          jsonrpc: '2.0',
          id: initId,
          method: 'initialize',
          params: initParams,
        });
      } catch (err) {
        clearTimeout(timer);
        pendingInternalRequests.delete(initId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    if (initResponse.error) {
      throw new Error(initResponse.error.message || 'Child initialize failed');
    }

    if (initResponse.result) {
      safeDbWrite(() => {
        db.updateServerCache(server.id, {
          cachedInitJson: JSON.stringify(initResponse.result),
        });
      });
    }

    spawned.write({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });

    childReady = true;
    lastActivityAt = Date.now();
    safeDbWrite(() => {
      db.upsertActiveProcess({
        serverId: server.id,
        proxyPid: process.pid,
        childPid: spawned.pid,
        state: 'running',
        lastActivityAt,
      });
    });

    setTimeout(() => {
      void sampleRamNow();
    }, 2500).unref();
  };


  const ensureChildReady = async (): Promise<void> => {
    if (transport && childReady) return;

    // A sleep/kill cycle may still be running; let it finish so the child we are
    // about to spawn cannot be confused with the one being torn down.
    if (sleepPromise) await sleepPromise;
    if (transport && childReady) return;

    // A child that never completed its handshake (failed spawn or initialize) is
    // abandoned here, otherwise spawning a replacement would orphan it.
    if (transport && !childReady && !childReadyPromise) {
      const abandoned = transport;
      transport = null;
      void abandoned.stop();
    }

    if (!childReadyPromise) {
      childReadyPromise = spawnAndInitializeChild().finally(() => {
        if (!childReady) {
          childReadyPromise = null;
        }
      });
    }
    await childReadyPromise;
  };

  const forwardRequestToChild = async (msg: JsonRpcMessage): Promise<void> => {
    const method = msg.method ?? 'unknown';
    const hasId = msg.id !== undefined && msg.id !== null;
    const startedAt = Date.now();
    lastActivityAt = startedAt;

    let toolName: string | null = null;
    if (method === 'tools/call' && typeof msg.params?.name === 'string') {
      toolName = msg.params.name;
    } else if (method === 'resources/read' && typeof msg.params?.uri === 'string') {
      toolName = msg.params.uri;
    } else if (method === 'prompts/get' && typeof msg.params?.name === 'string') {
      toolName = msg.params.name;
    }

    try {
      await ensureChildReady();
      if (hasId) {
        pendingClientRequests.set(String(msg.id), {
          id: msg.id!,
          method,
          toolName,
          startedAt,
        });
      }
      writeToChild(msg);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      log('ERROR', `Failed forwarding ${method}: ${errorMsg}`);
      if (hasId) {
        if (TRACKED_USAGE_METHODS.has(method)) {
          safeDbWrite(() => {
            db.recordUsage({
              serverId: server.id,
              clientId: server.clientId,
              method,
              toolName,
              durationMs: Date.now() - startedAt,
              success: false,
              errorMsg,
            });
          });
        }
        writeToClient({
          jsonrpc: '2.0',
          id: msg.id!,
          error: { code: -32000, message: errorMsg },
        });
      }
    }
  };

  const handleClientMessage = async (msg: JsonRpcMessage): Promise<void> => {
    const method = msg.method;
    const hasId = msg.id !== undefined && msg.id !== null;
    lastActivityAt = Date.now();

    if (!method) {
      if (transport && childReady) {
        writeToChild(msg);
      }
      return;
    }

    if (method === 'ping' && hasId) {
      writeToClient({ jsonrpc: '2.0', id: msg.id!, result: {} });
      return;
    }

    if (method === 'initialize') {
      clientInitParams = (msg.params as Record<string, unknown> | undefined) ?? null;
      const freshServer = db.getServer(server.id);
      const cachedInit = safeParseJson<{ protocolVersion?: string }>(
        freshServer?.cachedInitJson ?? null
      );
      const requestedVersion =
        typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : null;
      const cachedVersion = cachedInit?.protocolVersion ?? null;
      // The cached handshake may come from a different client speaking another
      // protocol revision; replaying it would break the session, so spawn instead.
      const cacheMatchesProtocol =
        !requestedVersion || !cachedVersion || requestedVersion === cachedVersion;

      if (lazy && cachedInit && cacheMatchesProtocol && !transport) {
        log('INFO', 'Serving initialize from cache (lazy-spawn active)');
        if (hasId) {
          writeToClient({ jsonrpc: '2.0', id: msg.id!, result: cachedInit });
        }
        return;
      }

      if (lazy && cachedInit && !cacheMatchesProtocol) {
        log(
          'INFO',
          `Cached initialize speaks ${cachedVersion ?? 'unknown'} but client requested ${requestedVersion ?? 'unknown'}; spawning child`
        );
      }

      // Cold start or non-lazy: spawn child and forward real initialize, gating childReady on response
      if (!transport) {
        const startedAt = Date.now();
        const latestServer = db.getServer(server.id) ?? server;
        const cmd = latestServer.command!;
        const args = latestServer.args;
        const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...latestServer.env };

        const spawned = spawnTransport(cmd, args, mergedEnv);

        if (hasId) {
          childReadyPromise = new Promise<void>((resolve, reject) => {
            pendingClientRequests.set(String(msg.id), {
              id: msg.id!,
              method: 'initialize',
              toolName: null,
              startedAt,
              onSettled: (responseMsg) => {
                if (responseMsg.error) {
                  reject(new Error(responseMsg.error.message || 'Child initialize failed'));
                  return;
                }
                childReady = true;
                lastActivityAt = Date.now();
                safeDbWrite(() => {
                  db.upsertActiveProcess({
                    serverId: server.id,
                    proxyPid: process.pid,
                    childPid: spawned.pid,
                    state: 'running',
                    lastActivityAt,
                  });
                });
                setTimeout(() => {
                  void sampleRamNow();
                }, 2500).unref();
                resolve();
              },
              onFailed: (err) => {
                reject(err);
              },
            });
          }).finally(() => {
            if (!childReady) {
              childReadyPromise = null;
            }
          });
          // Prevent UnhandledPromiseRejection if no follow-up request awaits childReadyPromise
          childReadyPromise.catch(() => {});
        }

        try {
          writeToChild(msg);
        } catch (err) {
          const errorMsg = err instanceof Error ? err.message : String(err);
          if (hasId && pendingClientRequests.has(String(msg.id))) {
            const pending = pendingClientRequests.get(String(msg.id))!;
            pendingClientRequests.delete(String(msg.id));
            pending.onFailed?.(err instanceof Error ? err : new Error(errorMsg));
            writeToClient({
              jsonrpc: '2.0',
              id: msg.id!,
              error: { code: -32000, message: errorMsg },
            });
          }
        }
        return;
      }

      await forwardRequestToChild(msg);
      return;
    }

    if (method === 'notifications/initialized') {
      if (transport && !childReady && childReadyPromise) {
        try {
          await childReadyPromise;
        } catch {
          return;
        }
      }
      if (transport && childReady) {
        writeToChild(msg);
      }
      return;
    }

    if (method === 'tools/list') {
      const freshServer = db.getServer(server.id);
      const cachedTools = safeParseJson<unknown>(freshServer?.cachedToolsJson ?? null);
      if (lazy && cachedTools && !transport) {
        log('INFO', 'Serving tools/list from cache (lazy-spawn active)');
        if (hasId) {
          writeToClient({ jsonrpc: '2.0', id: msg.id!, result: cachedTools });
        }
        return;
      }
      await forwardRequestToChild(msg);
      return;
    }

    await forwardRequestToChild(msg);
  };

  // Idle auto-sleep loop
  let idleTimer: NodeJS.Timeout | null = null;
  if (idleTimeoutSec > 0) {
    const intervalMs = Math.min(2000, Math.max(200, idleTimeoutSec * 250));
    idleTimer = setInterval(() => {
      if (
        transport &&
        childReady &&
        !sleepPromise &&
        pendingClientRequests.size === 0 &&
        Date.now() - lastActivityAt >= idleTimeoutSec * 1000
      ) {
        void sleepChild(`idle for ${idleTimeoutSec}s`);
      }
    }, intervalMs);
    idleTimer.unref();
  }

  // Periodic RAM sampling loop
  const ramTimer = setInterval(() => {
    void sampleRamNow();
  }, 60_000);
  ramTimer.unref();

  let shutdownDone = false;
  const shutdown = async (): Promise<void> => {
    if (shutdownDone) return;
    shutdownDone = true;
    shuttingDown = true;
    if (idleTimer) clearInterval(idleTimer);
    clearInterval(ramTimer);
    await sleepChild('proxy shutdown');
    try {
      if (!dbClosed) {
        db.clearActiveProcess(server.id);
        db.close();
        dbClosed = true;
      }
    } catch {
      dbClosed = true;
    }
  };

  let stdinQueue = Promise.resolve();
  let stdinBuffer = '';

  await new Promise<void>((resolve) => {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      stdinBuffer += chunk;
      let idx = stdinBuffer.indexOf('\n');
      while (idx !== -1) {
        const line = stdinBuffer.slice(0, idx).replace(/\r$/, '').trim();
        stdinBuffer = stdinBuffer.slice(idx + 1);
        if (line.length > 0) {
          stdinQueue = stdinQueue.then(async () => {
            try {
              const parsed = JSON.parse(line) as JsonRpcMessage;
              await handleClientMessage(parsed);
            } catch (err) {
              log('WARN', `Invalid JSON from client stdin: ${String(err)}`);
            }
          });
        }
        idx = stdinBuffer.indexOf('\n');
      }
    });

    const onClose = (): void => {
      void stdinQueue.finally(async () => {
        await shutdown();
        resolve();
      });
    };

    process.stdin.on('end', onClose);
    process.stdin.on('close', onClose);
    process.once('SIGINT', onClose);
    process.once('SIGTERM', onClose);
  });
}
