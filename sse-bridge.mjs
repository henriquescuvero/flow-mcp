import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

const port = Number(process.env.MCP_HTTP_PORT || 8000);

let child = null;
const sseClients = new Set();
const pendingRequests = new Map(); // id -> { res, timer }
let stdoutBuffer = '';

function startChild() {
  console.log('Starting flow-mcp stdio child process...');
  child = spawn(process.execPath, ['dist/index.js'], {
    env: { ...process.env },
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk.toString();
    const lines = stdoutBuffer.split('\n');
    stdoutBuffer = lines.pop();
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      let msg = null;
      try {
        msg = JSON.parse(trimmed);
      } catch (err) {
        console.error('Failed to parse stdout line as JSON:', trimmed);
        continue;
      }

      // 1. If this message matches a pending HTTP POST request, resolve it
      if (msg && msg.id !== undefined && pendingRequests.has(msg.id)) {
        const pending = pendingRequests.get(msg.id);
        pendingRequests.delete(msg.id);
        clearTimeout(pending.timer);
        try {
          pending.res.writeHead(200, {
            'Content-Type': 'application/json',
            'mcp-session-id': pending.sessionId,
          });
          pending.res.end(JSON.stringify(msg));
        } catch (e) {
          console.error('Error responding to HTTP request:', e);
        }
      }

      // 2. Broadcast to all active SSE clients
      for (const client of sseClients) {
        try {
          client.write(`event: message\ndata: ${trimmed}\n\n`);
        } catch (e) {
          sseClients.delete(client);
        }
      }
    }
  });

  child.on('error', (err) => {
    console.error('Child spawn error:', err);
  });

  child.on('exit', (code) => {
    console.log(`flow-mcp child exited with code ${code}, restarting in 2s...`);
    // Reject all pending requests
    for (const [id, pending] of pendingRequests.entries()) {
      clearTimeout(pending.timer);
      try {
        pending.res.writeHead(502, { 'Content-Type': 'application/json' });
        pending.res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Server process exited' } }));
      } catch (_) {}
    }
    pendingRequests.clear();
    setTimeout(startChild, 2000);
  });
}

startChild();

const server = createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, HEAD, DELETE');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id, Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  // Healthcheck
  if (pathname === '/health' || pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', name: 'flow-mcp', mode: 'streamable-http+sse' }));
    return;
  }

  // Handle SSE GET stream (either explicitly /sse or GET with Accept: text/event-stream)
  const accept = req.headers['accept'] || '';
  const wantsSse = req.method === 'GET' && (pathname === '/sse' || accept.includes('text/event-stream'));

  if (wantsSse) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    // For legacy SSE clients, send the endpoint event
    res.write(`event: endpoint\ndata: /messages\n\n`);
    sseClients.add(res);
    req.on('close', () => {
      sseClients.delete(res);
    });
    return;
  }

  // Plain GET without text/event-stream on root or /mcp
  if (req.method === 'GET' || req.method === 'HEAD') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', name: 'flow-mcp', mode: 'streamable-http+sse' }));
    return;
  }

  // Handle POST (JSON-RPC) on ANY endpoint: /messages, /mcp, /sse, /
  if (req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (!child || !child.stdin) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Process not ready' } }));
        return;
      }

      let parsed = null;
      try {
        parsed = JSON.parse(body);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' } }));
        return;
      }

      const sessionId = req.headers['mcp-session-id'] || randomUUID();

      // If notification (no id)
      if (parsed.id === undefined) {
        child.stdin.write(body.trim() + '\n');
        res.writeHead(202, {
          'Content-Type': 'text/plain',
          'mcp-session-id': sessionId,
        });
        res.end('Accepted');
        return;
      }

      // If request with ID, wait for response
      const timer = setTimeout(() => {
        if (pendingRequests.has(parsed.id)) {
          pendingRequests.delete(parsed.id);
          try {
            res.writeHead(504, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, error: { code: -32603, message: 'Request timeout' } }));
          } catch (_) {}
        }
      }, 45000);

      pendingRequests.set(parsed.id, { res, timer, sessionId });
      child.stdin.write(body.trim() + '\n');
    });
    return;
  }

  // Fallback
  res.writeHead(405, { 'Content-Type': 'text/plain' });
  res.end('Method Not Allowed');
});

server.listen(port, '0.0.0.0', () => {
  console.log(`MCP Streamable HTTP / SSE bridge listening on port ${port}`);
});
