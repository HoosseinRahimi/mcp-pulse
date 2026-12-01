import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PulseDb } from './db.js';
import { getDbPath, getServerLogPath } from './paths.js';
import { getProcessTreeUsage, killProcessTree } from './process-monitor.js';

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
    throw new Error(`Server not found in mcp-pulse database: ${options.serverId}`);
  }
  if (!server.command) {
    db.close();
    throw new Error(`Server ${options.serverId} has no stdio command configured`);
  }

  const settings = db.getSettings();
  const lazy = options.lazy ?? settings.lazySpawn;
  const idleTimeoutSec = options.idleTimeoutSec ?? server.idleTimeoutSec ?? settings.idleSleepSec;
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

  let child: ChildProcessWithoutNullStreams | null = null;
  let childReady = false;
  let childReadyPromise: Promise<void> | null = null;
  let sleepPromise: Promise<void> | null = null;
  let intentionalSleep = false;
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
    if (!child || !child.stdin.writable) {
      throw new Error('MCP child process stdin is not writable');
    }
    child.stdin.write(JSON.stringify(msg) + '\n');
  };

  const sampleRamNow = async (): Promise<void> => {
    const current = child;
    if (shuttingDown || dbClosed || !current || !current.pid || !childReady) return;
    const pid = current.pid;
    try {
      const info = await getProcessTreeUsage(pid);
      if (shuttingDown || dbClosed || child !== current || !childReady) return;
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
    if (!child) return;

    sleepPromise = (async () => {
      const target = child;
      if (!target) return;
      const pid = target.pid;
      intentionalSleep = true;
      childReady = false;
      childReadyPromise = null;
      child = null;

      log('INFO', `Sleeping child process (${reason}), pid=${pid ?? 'unknown'}`);
      if (pid) {
        await killProcessTree(pid);
      } else {
        target.kill();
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
        const estimatedTokens = Math.ceil(resultJson.length / 4);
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
          childPid: child?.pid ?? null,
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

  const spawnChildProcess = (
    cmd: string,
    args: string[],
    mergedEnv: NodeJS.ProcessEnv
  ): ChildProcessWithoutNullStreams => {
    const isDirectNode =
      cmd === process.execPath ||
      path.basename(cmd).toLowerCase() === 'node' ||
      path.basename(cmd).toLowerCase() === 'node.exe';
    const useShell = process.platform === 'win32' && !isDirectNode && !/\.exe$/i.test(cmd);

    intentionalSleep = false;
    safeDbWrite(() => {
      db.upsertActiveProcess({
        serverId: server.id,
        proxyPid: process.pid,
        childPid: null,
        state: 'starting',
        lastActivityAt: Date.now(),
      });
    });

    log('INFO', `Spawning child: ${cmd} ${args.join(' ')} (shell=${String(useShell)})`);
    const spawned = spawn(cmd, args, {
      env: mergedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: useShell,
      windowsHide: true,
    });
    child = spawned;

    let stdoutBuffer = '';
    spawned.stdout.setEncoding('utf8');
    spawned.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      let idx = stdoutBuffer.indexOf('\n');
      while (idx !== -1) {
        const line = stdoutBuffer.slice(0, idx).replace(/\r$/, '').trim();
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        if (line.length > 0) {
          try {
            const parsed = JSON.parse(line) as JsonRpcMessage;
            handleChildMessage(parsed);
          } catch (err) {
            log('WARN', `Invalid JSON from child stdout: ${String(err)} | line=${line}`);
          }
        }
        idx = stdoutBuffer.indexOf('\n');
      }
    });

    spawned.stderr.setEncoding('utf8');
    spawned.stderr.on('data', (chunk: string) => {
      log('STDERR', chunk.trimEnd());
    });

    spawned.stdin.on('error', (err) => {
      log('WARN', `Child stdin error: ${err.message}`);
    });

    spawned.on('error', (err) => {
      const reason = `Failed to spawn MCP server "${cmd}": ${err.message}`;
      log('ERROR', reason);
      if (child === spawned) {
        child = null;
        childReady = false;
        childReadyPromise = null;
      }
      failPendingRequests(reason, err);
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
    });

    spawned.on('exit', (code, signal) => {
      const wasIntentional = intentionalSleep || shuttingDown;
      log(
        wasIntentional ? 'INFO' : 'WARN',
        `Child exited code=${String(code)} signal=${String(signal)} intentional=${String(wasIntentional)}`
      );

      if (child === spawned) {
        child = null;
        childReady = false;
        childReadyPromise = null;
      }

      if (!wasIntentional) {
        const reason = `MCP server exited unexpectedly (code=${String(code)})`;
        failPendingRequests(reason, new Error(reason));
      } else {
        for (const [idKey, waiter] of pendingInternalRequests.entries()) {
          pendingInternalRequests.delete(idKey);
          waiter.reject(new Error(`MCP child stopped during handshake (code=${String(code)})`));
        }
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
    });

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

    const spawned = spawnChildProcess(cmd, args, mergedEnv);

    // Perform internal MCP initialize handshake
    const initId = `__pulse_init_${++internalSeq}`;
    const initParams = clientInitParams ?? {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'mcp-pulse-proxy', version: '0.1.0' },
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
        writeToChild({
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

    writeToChild({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });

    childReady = true;
    lastActivityAt = Date.now();
    safeDbWrite(() => {
      db.upsertActiveProcess({
        serverId: server.id,
        proxyPid: process.pid,
        childPid: spawned.pid ?? null,
        state: 'running',
        lastActivityAt,
      });
    });

    setTimeout(() => {
      void sampleRamNow();
    }, 2500).unref();
  };

  const ensureChildReady = async (): Promise<void> => {
    if (child && childReady) return;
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
      if (child && childReady) {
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
      const cachedInit = safeParseJson<unknown>(freshServer?.cachedInitJson ?? null);

      if (lazy && cachedInit && !child) {
        log('INFO', 'Serving initialize from cache (lazy-spawn active)');
        if (hasId) {
          writeToClient({ jsonrpc: '2.0', id: msg.id!, result: cachedInit });
        }
        return;
      }

      // Cold start or non-lazy: spawn child and forward real initialize, gating childReady on response
      if (!child) {
        const startedAt = Date.now();
        const latestServer = db.getServer(server.id) ?? server;
        const cmd = latestServer.command!;
        const args = latestServer.args;
        const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...latestServer.env };

        const spawned = spawnChildProcess(cmd, args, mergedEnv);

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
                    childPid: spawned.pid ?? null,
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
      if (child && !childReady && childReadyPromise) {
        try {
          await childReadyPromise;
        } catch {
          return;
        }
      }
      if (child && childReady) {
        writeToChild(msg);
      }
      return;
    }

    if (method === 'tools/list') {
      const freshServer = db.getServer(server.id);
      const cachedTools = safeParseJson<unknown>(freshServer?.cachedToolsJson ?? null);
      if (lazy && cachedTools && !child) {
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
        child &&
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
