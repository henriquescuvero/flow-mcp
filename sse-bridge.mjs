import { spawn } from 'node:child_process';
import { createServer } from 'node:http';

const port = Number(process.env.MCP_HTTP_PORT || 8000);

let child = null;
const clients = new Set();
const pendingHttpRequests = new Map(); // id -> res

function startChild() {
  console.log('Starting flow-mcp stdio child process...');
  child = spawn('node', ['dist/index.js'], {
    env: { ...process.env },
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      
      // Check if any direct HTTP POST is waiting for this response
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pendingHttpRequests.has(msg.id)) {
          const waitingRes = pendingHttpRequests.get(msg.id);
          pendingHttpRequests.delete(msg.id);
          if (!waitingRes.writableEnded) {
            waitingRes.writeHead(200, { 'Content-Type': 'application/json' });
            waitingRes.end(line);
          }
        }
      } catch (err) {
        // ignore JSON parse error for logging
      }

      // Broadcast to all active SSE subscribers
      for (const client of clients) {
        try {
          client.write(`event: message\ndata: ${line}\n\n`);
        } catch (e) {
          clients.delete(client);
        }
      }
    }
  });

  child.on('error', (err) => {
    console.error('Child spawn error:', err);
  });

  child.on('exit', (code) => {
    console.log(`flow-mcp child exited with code ${code}, restarting in 2s...`);
    setTimeout(startChild, 2000);
  });
}

startChild();

const server = createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-flow-token, Accept');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const accept = req.headers.accept || '';

  console.log(`[bridge] ${req.method} ${url.pathname} (accept: ${accept})`);

  // Handle HEAD requests
  if (req.method === 'HEAD') {
    res.writeHead(200, {
      'Content-Type': pathname === '/sse' || pathname === '/mcp' ? 'text/event-stream' : 'application/json',
      'Cache-Control': 'no-cache',
    });
    res.end();
    return;
  }

  // Health check endpoint
  if ((pathname === '/health' || pathname === '/api/health') && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', name: 'flow-mcp', mode: 'sse' }));
    return;
  }

  // SSE streaming endpoint (supports /sse, /mcp, or root with event-stream header)
  const isSsePath = pathname === '/sse' || pathname === '/mcp';
  const isSseRequest = isSsePath || accept.includes('text/event-stream');

  if (isSseRequest && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    // Send endpoint event for MCP SSE protocol
    res.write(`event: endpoint\ndata: /messages\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  // If plain GET on root, return info
  if (pathname === '/' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', name: 'flow-mcp', mode: 'sse', sseEndpoint: '/sse', messagesEndpoint: '/messages' }));
    return;
  }

  // POST requests (supports /messages, /sse, /mcp, or /)
  if (req.method === 'POST') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const trimmed = body.trim();
      if (!child || !child.stdin) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('Service Unavailable');
        return;
      }

      // If clients are connected via SSE and this is a post to /messages, use standard SSE return
      if (clients.size > 0 && pathname === '/messages') {
        child.stdin.write(trimmed + '\n');
        res.writeHead(202, { 'Content-Type': 'text/plain' });
        res.end('Accepted');
        return;
      }

      // Otherwise, handle as Streamable HTTP or direct JSON-RPC POST
      try {
        const json = JSON.parse(trimmed);
        if (json.id !== undefined) {
          // Register waiting HTTP request
          pendingHttpRequests.set(json.id, res);
          
          // Set a 30s timeout so connection doesn't hang indefinitely
          const timer = setTimeout(() => {
            if (pendingHttpRequests.has(json.id)) {
              pendingHttpRequests.delete(json.id);
              if (!res.writableEnded) {
                res.writeHead(504, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, error: { code: -32000, message: 'Request timed out' } }));
              }
            }
          }, 30000);

          req.on('close', () => {
            clearTimeout(timer);
            pendingHttpRequests.delete(json.id);
          });
        }
      } catch (e) {
        // not valid json-rpc, just write anyway
      }

      child.stdin.write(trimmed + '\n');

      // If notification (no id) or already written
      if (!res.writableEnded && clients.size > 0) {
        res.writeHead(202, { 'Content-Type': 'text/plain' });
        res.end('Accepted');
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
});

server.on('error', (err) => {
  console.error('HTTP server error:', err);
  if (err.code === 'EADDRINUSE') {
    console.log('Port in use, retrying in 2s...');
    setTimeout(() => {
      server.close();
      server.listen(port, '0.0.0.0');
    }, 2000);
  }
});

server.listen(port, '0.0.0.0', () => {
  console.log(`MCP SSE bridge listening on port ${port}`);
});
