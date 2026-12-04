import http from 'node:http';

// Minimal Streamable-HTTP MCP server used by the remote-proxy test.
const bootLogPath = process.env.MOCK_BOOT_LOG;
if (bootLogPath) {
  const fs = await import('node:fs');
  fs.appendFileSync(bootLogPath, `${process.pid}\n`, 'utf8');
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'DELETE') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405);
    res.end();
    return;
  }

  let body = '';
  for await (const chunk of req) body += chunk;

  let msg;
  try {
    msg = JSON.parse(body || '{}');
  } catch {
    res.writeHead(400);
    res.end();
    return;
  }

  const reply = (payload) => {
    res.writeHead(200, {
      'content-type': 'application/json',
      'mcp-session-id': 'mock-http-session',
    });
    res.end(JSON.stringify(payload));
  };

  if (msg.method === 'initialize') {
    reply({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-http-mcp-server', version: '1.0.0' },
      },
    });
    return;
  }

  if (msg.method === 'notifications/initialized') {
    res.writeHead(202);
    res.end();
    return;
  }

  if (msg.method === 'tools/list') {
    reply({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'http_echo',
            description: 'Echoes text through the remote transport',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          },
        ],
      },
    });
    return;
  }

  if (msg.method === 'tools/call') {
    reply({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [
          {
            type: 'text',
            text: `http-echo:${msg.params?.arguments?.text ?? ''}:${msg.params?.name ?? ''}`,
          },
        ],
      },
    });
    return;
  }

  if (msg.id !== undefined) {
    reply({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  res.writeHead(202);
  res.end();
});

server.listen(0, '127.0.0.1', () => {
  process.stdout.write(`PORT:${server.address().port}\n`);
});
