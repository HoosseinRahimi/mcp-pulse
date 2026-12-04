import fs from 'node:fs';
import { PulseDb } from './db.js';
import { getDbPath, getServerLogPath } from './paths.js';

export interface RunHttpProxyOptions {
  serverId: string;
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

const TRACKED_USAGE_METHODS = new Set(['tools/call', 'resources/read', 'prompts/get']);

/** Parses a `text/event-stream` body into the JSON-RPC messages it carries. */
export function parseSseMessages(raw: string): JsonRpcMessage[] {
  const messages: JsonRpcMessage[] = [];
  let dataLines: string[] = [];

  const flush = (): void => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (!payload) return;
    try {
      const parsed = JSON.parse(payload) as JsonRpcMessage | JsonRpcMessage[];
      if (Array.isArray(parsed)) messages.push(...parsed);
      else messages.push(parsed);
    } catch {
      // Ignore non-JSON SSE payloads (comments, keep-alives)
    }
  };

  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === '') {
      flush();
      continue;
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice('data:'.length).trimStart());
    }
  }
  flush();
  return messages;
}

/** Parses a plain JSON body that may hold one message, an array, or JSON lines. */
function parseJsonBody(raw: string): JsonRpcMessage[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as JsonRpcMessage | JsonRpcMessage[];
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    const messages: JsonRpcMessage[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      const candidate = line.trim();
      if (!candidate) continue;
      try {
        messages.push(JSON.parse(candidate) as JsonRpcMessage);
      } catch {
        // Ignore trailing garbage
      }
    }
    return messages;
  }
}

function toolNameOf(msg: JsonRpcMessage): string | null {
  const method = msg.method;
  if (method === 'tools/call' && typeof msg.params?.name === 'string') return msg.params.name;
  if (method === 'resources/read' && typeof msg.params?.uri === 'string') return msg.params.uri;
  if (method === 'prompts/get' && typeof msg.params?.name === 'string') return msg.params.name;
  return null;
}

/**
 * Transparent stdio-to-HTTP relay for remote MCP servers: the client still speaks
 * stdio to us, and every JSON-RPC message is forwarded to the server's Streamable
 * HTTP endpoint. This makes remote servers measurable (and optimizable) at all.
 */
export async function runHttpProxy(options: RunHttpProxyOptions): Promise<void> {
  const db = new PulseDb(options.dbPath ?? getDbPath());
  const server = db.getServer(options.serverId);

  if (!server) {
    db.close();
    throw new Error(
      `Server not found in mcp-pulse database: ${options.serverId}. Run "mcp-pulse scan" first.`
    );
  }
  if (!server.url) {
    db.close();
    throw new Error(`Server ${options.serverId} has no remote url configured`);
  }

  const url = server.url;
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

  let sessionId: string | null = null;
  let shuttingDown = false;

  db.upsertActiveProcess({
    serverId: server.id,
    proxyPid: process.pid,
    childPid: null,
    state: 'running',
    lastActivityAt: Date.now(),
  });

  const record = (
    method: string,
    toolName: string | null,
    durationMs: number,
    errorMsg: string | null
  ): void => {
    if (shuttingDown) return;
    if (!TRACKED_USAGE_METHODS.has(method)) return;
    try {
      db.recordUsage({
        serverId: server.id,
        clientId: server.clientId,
        method,
        toolName,
        durationMs,
        success: errorMsg === null,
        errorMsg,
      });
    } catch (err) {
      log('WARN', `DB write skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const relay = async (msg: JsonRpcMessage): Promise<void> => {
    const method = msg.method ?? 'unknown';
    const hasId = msg.id !== undefined && msg.id !== null;
    const toolName = toolNameOf(msg);
    const startedAt = Date.now();

    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      if (sessionId) headers['mcp-session-id'] = sessionId;

      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(msg),
      });

      const newSessionId = response.headers.get('mcp-session-id');
      if (newSessionId) sessionId = newSessionId;

      if (!response.ok) {
        const body = await response.text().catch(() => '');
        throw new Error(
          `HTTP ${response.status} ${response.statusText}${body ? `: ${body.slice(0, 300)}` : ''}`
        );
      }

      const contentType = response.headers.get('content-type') ?? '';
      const bodyText = await response.text();
      const messages = contentType.includes('text/event-stream')
        ? parseSseMessages(bodyText)
        : parseJsonBody(bodyText);

      for (const outgoing of messages) {
        process.stdout.write(JSON.stringify(outgoing) + '\n');
      }

      if (TRACKED_USAGE_METHODS.has(method)) {
        const errorMessage =
          messages.find((m) => m.error && m.error.message)?.error?.message ?? null;
        record(method, toolName, Date.now() - startedAt, errorMessage);
      }

      if (hasId && !messages.some((m) => String(m.id) === String(msg.id))) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'Upstream MCP server returned no response' },
          }) + '\n'
        );
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      log('ERROR', `Failed relaying ${method}: ${errorMsg}`);
      record(method, toolName, Date.now() - startedAt, errorMsg);
      if (hasId) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: errorMsg },
          }) + '\n'
        );
      }
    }
  };

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (sessionId) {
      try {
        await fetch(url, { method: 'DELETE', headers: { 'mcp-session-id': sessionId } });
      } catch {
        // Session termination is best effort
      }
    }
    try {
      db.clearActiveProcess(server.id);
      db.close();
    } catch {
      // Ignore close errors
    }
  };

  let queue = Promise.resolve();
  let buffer = '';

  await new Promise<void>((resolve) => {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '').trim();
        buffer = buffer.slice(idx + 1);
        if (line.length > 0) {
          queue = queue.then(async () => {
            try {
              await relay(JSON.parse(line) as JsonRpcMessage);
            } catch (err) {
              log('WARN', `Invalid JSON from client stdin: ${String(err)}`);
            }
          });
        }
        idx = buffer.indexOf('\n');
      }
    });

    const onClose = (): void => {
      void queue.finally(async () => {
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
