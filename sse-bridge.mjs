import { spawn } from 'node:child_process';
import { createServer } from 'node:http';

const port = Number(process.env.MCP_HTTP_PORT || 8000);

let child = null;
const clients = new Set();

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
      for (const client of clients) {
        client.write(`event: message\ndata: ${line}\n\n`);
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
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-flow-token');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/health' || url.pathname === '/api/health' || url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', name: 'flow-mcp', mode: 'sse' }));
    return;
  }

  if (url.pathname === '/sse' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });
    res.write(`event: endpoint\ndata: /messages\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  if (url.pathname === '/messages' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (child && child.stdin) {
        child.stdin.write(body.trim() + '\n');
        res.writeHead(202, { 'Content-Type': 'text/plain' });
        res.end('Accepted');
      } else {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('Service Unavailable');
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
    console.log('Port 8000 in use, retrying in 2s...');
    setTimeout(() => {
      server.close();
      server.listen(port, '0.0.0.0');
    }, 2000);
  }
});

server.listen(port, '0.0.0.0', () => {
  console.log(`MCP SSE bridge listening on port ${port}`);
});
