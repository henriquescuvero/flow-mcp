import './setup-chrome.mjs';
import { dumpLogs } from './debug-config.mjs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve, extname, basename } from 'node:path';

const port = Number(process.env.MCP_HTTP_PORT || 8000);
// Where flow-mcp writes its outputs. Must match FLOW_MCP_OUTPUT in the service; defaults to the old location.
const OUTPUT_ROOT = process.env.FLOW_MCP_OUTPUT || '/root/flow-mcp-out';
// The only folder the upload route may write to (input images for Flow, e.g. first_frame).
const ENTRADA_DIR = '/config/flow-mcp-out/entrada';

let child = null;
const clients = new Set();
const pendingHttpRequests = new Map(); // id -> res
const recentLogs = [];

function log(msg) {
  console.log(msg);
  recentLogs.push(`[${new Date().toISOString()}] ${msg}`);
  if (recentLogs.length > 200) recentLogs.shift();
}

try {
  if (existsSync('/config')) {
    log('[config.ls] ' + readdirSync('/config').join(', '));
    if (existsSync('/config/.config/labwc/autostart')) {
      log('[config.autostart]\n' + readFileSync('/config/.config/labwc/autostart', 'utf8'));
    }
  }
} catch (e) {
  log('[config.readErr] ' + e.message);
}

async function checkCdp() {
  const cdpUrl = process.env.FLOW_MCP_CDP_URL || `http://${process.env.FLOW_MCP_CDP_HOST || '127.0.0.1'}:${process.env.FLOW_MCP_CDP_PORT || 9222}`;
  try {
    const res = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) {
      const data = await res.json();
      log(`[cdp.ok] Connected to Chrome CDP at ${cdpUrl}: ${data.Browser}`);
    } else {
      log(`[cdp.err] CDP returned status ${res.status}`);
    }
  } catch (err) {
    log(`[cdp.err] Cannot reach Chrome CDP at ${cdpUrl}: ${err.message}`);
  }
}

function startChild() {
  log('Starting flow-mcp stdio child process...');
  child = spawn('node', ['dist/index.js'], {
    env: { ...process.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  child.stderr.on('data', (chunk) => {
    log(`[child.stderr] ${chunk.toString().trim()}`);
  });

  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      log(`[child.stdout] ${line.slice(0, 200)}...`);
      
      // Check if any direct HTTP POST is waiting for this response
      try {
        const msg = JSON.parse(line);
        const reqId = msg.id;
        if (reqId !== undefined) {
          const waitingRes = pendingHttpRequests.get(reqId) ?? 
                             pendingHttpRequests.get(String(reqId)) ?? 
                             pendingHttpRequests.get(Number(reqId));
          if (waitingRes) {
            pendingHttpRequests.delete(reqId);
            pendingHttpRequests.delete(String(reqId));
            pendingHttpRequests.delete(Number(reqId));
            if (!waitingRes.writableEnded) {
              log(`[bridge] Responding to waiting HTTP POST (id=${reqId})`);
              waitingRes.writeHead(200, {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-flow-token, Accept',
              });
              waitingRes.end(line);
            }
          }
        }
      } catch (err) {
        log(`[child.stdout.parseError] ${err}`);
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
    log(`Child spawn error: ${err}`);
  });

  child.on('exit', (code) => {
    log(`flow-mcp child exited with code ${code}, restarting in 2s...`);
    setTimeout(startChild, 2000);
  });
}

dumpLogs(log);
startChild();
setInterval(checkCdp, 10000);
checkCdp();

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

  log(`[http.req] ${req.method} ${url.pathname}${url.search} (accept: ${accept})`);

  // Diagnosis and file routes all need "Authorization: Bearer <FLOW_FILES_TOKEN>". Without the env var they answer 404
  // (disabled); with it, a missing or wrong token gets 401. The token is never logged.
  const tokenStatus = () => {
    const token = process.env.FLOW_FILES_TOKEN || '';
    if (!token) return 404;
    const given = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const ok = token.length >= 24 && given.length === token.length &&
      timingSafeEqual(Buffer.from(given), Buffer.from(token));
    return ok ? 200 : 401;
  };

  // Logs endpoint for diagnosis
  if (pathname === '/logs') {
    const status = tokenStatus();
    if (status !== 200) {
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end(status === 401 ? 'Unauthorized' : 'Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(recentLogs.join('\n'));
    return;
  }

  // Authenticated file access.
  //   GET /files-list                       -> every file under both roots, with size and mtime
  //   GET /files/out/<relative path>        -> file under /root/flow-mcp-out (final outputs)
  //   GET /files/downloads/<relative path>  -> file under /config/flow-mcp/downloads (raw Chrome downloads)
  //   DELETE /files/<root>/<relative path>   -> removes ONE regular file under those roots (never a folder)
  //   POST /files/in/<name>                  -> uploads one image (.jpg/.jpeg/.png/.webp, max 10 MB) into ENTRADA_DIR only
  if (pathname.startsWith('/files/in/') && req.method === 'POST') {
    const status = tokenStatus();
    if (status !== 200) {
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end(status === 401 ? 'Unauthorized' : 'Not Found');
      return;
    }
    const MAX_UPLOAD = 10 * 1024 * 1024;
    const name = decodeURIComponent(pathname.slice('/files/in/'.length));
    const valid = name && !name.includes('/') && !name.includes('\\') && !name.includes('..') && !name.startsWith('.') &&
      /\.(jpe?g|png|webp)$/i.test(name);
    if (!valid) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Bad name or extension');
      return;
    }
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_UPLOAD) {
      res.writeHead(413, { 'Content-Type': 'text/plain' });
      res.end('Too large');
      req.resume();
      return;
    }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_UPLOAD) {
        tooLarge = true;
        res.writeHead(413, { 'Content-Type': 'text/plain' });
        res.end('Too large');
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      const target = resolve(ENTRADA_DIR, name);
      if (!target.startsWith(ENTRADA_DIR + '/')) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('Bad name');
        return;
      }
      mkdirSync(ENTRADA_DIR, { recursive: true });
      writeFileSync(target, Buffer.concat(chunks));
      log(`[files.uploaded] ${target} (${size} bytes)`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ saved: target, bytes: size }));
    });
    return;
  }
  if (pathname.startsWith('/files/') && req.method === 'DELETE') {
    const status = tokenStatus();
    if (status !== 200) {
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end(status === 401 ? 'Unauthorized' : 'Not Found');
      return;
    }
    const roots = { out: resolve(OUTPUT_ROOT), downloads: resolve('/config/flow-mcp/downloads') };
    const [, , rootName, ...parts] = pathname.split('/');
    const root = roots[rootName];
    const target = root && parts.length ? resolve(root, ...parts.map((p) => decodeURIComponent(p))) : '';
    if (!root || !target.startsWith(root + '/') || !existsSync(target) || !statSync(target).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }
    unlinkSync(target);
    log(`[files.deleted] ${target}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ deleted: target }));
    return;
  }
  if ((pathname === '/files-list' || pathname.startsWith('/files/')) && req.method === 'GET') {
    const status = tokenStatus();
    if (status !== 200) {
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end(status === 401 ? 'Unauthorized' : 'Not Found');
      return;
    }
    const roots = { out: resolve(OUTPUT_ROOT), downloads: resolve('/config/flow-mcp/downloads') };
    const walk = (dir, base) => {
      if (!existsSync(dir)) return [];
      return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
        const full = resolve(dir, d.name);
        const rel = base ? `${base}/${d.name}` : d.name;
        if (d.isDirectory()) return walk(full, rel);
        if (!d.isFile()) return [];
        const st = statSync(full);
        return [{ path: rel, bytes: st.size, modified: st.mtime.toISOString() }];
      });
    };
    if (pathname === '/files-list') {
      const listing = Object.fromEntries(Object.entries(roots).map(([k, dir]) => [k, walk(dir, '')]));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(listing, null, 2));
      return;
    }
    const [, , rootName, ...parts] = pathname.split('/');
    const root = roots[rootName];
    const file = root && parts.length ? resolve(root, ...parts.map((p) => decodeURIComponent(p))) : '';
    if (!root || !file.startsWith(root + '/') || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }
    const size = statSync(file).size;
    const name = basename(file);
    res.writeHead(200, { 'Content-Type': extname(file).toLowerCase() === '.mp4' ? 'video/mp4' : 'application/octet-stream', 'Content-Length': size, 'Content-Disposition': `attachment; filename="${name}"` });
    createReadStream(file).pipe(res);
    return;
  }

  // List directory contents for diagnosis
  if (pathname === '/ls' && req.method === 'GET') {
    const status = tokenStatus();
    if (status !== 200) {
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end(status === 401 ? 'Unauthorized' : 'Not Found');
      return;
    }
    const targetDir = url.searchParams.get('dir') || OUTPUT_ROOT;
    try {
      if (existsSync(targetDir)) {
        const files = readdirSync(targetDir);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ dir: targetDir, files }));
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Directory does not exist', dir: targetDir }));
      }
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Direct file download from /root/flow-mcp-out, /config/Downloads, /config/flow-mcp
  if (pathname.startsWith('/files/') && req.method === 'GET') {
    const relPath = decodeURIComponent(pathname.replace(/^\/files\//, ''));
    let filePath = resolve(OUTPUT_ROOT, relPath);
    if (!existsSync(filePath)) filePath = resolve('/config/Downloads', relPath);
    if (!existsSync(filePath)) filePath = resolve('/config/flow-mcp/downloads', relPath);
    if (!existsSync(filePath)) filePath = resolve('/config/Desktop', relPath);
    if (!existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('File not found');
      return;
    }
    const stat = statSync(filePath);
    const mimeTypes = {
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
      '.mov': 'video/quicktime',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.gif': 'image/gif'
    };
    const ext = extname(filePath).toLowerCase();
    const contentType = mimeTypes[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stat.size,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*'
    });
    createReadStream(filePath).pipe(res);
    return;
  }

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
    res.end(JSON.stringify({ status: 'ok', name: 'flow-mcp', mode: 'streamable-http+sse' }));
    return;
  }

  // SSE streaming endpoint (supports /sse, /mcp, or root with event-stream header)
  const isSsePath = pathname === '/sse' || pathname === '/mcp';
  const isSseRequest = isSsePath || accept.includes('text/event-stream');

  if (isSseRequest && req.method === 'GET') {
    log(`[bridge] Starting SSE stream for client (total=${clients.size + 1})`);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const host = req.headers.host || 'flow-mcp.henrique.7osjvf.easypanel.host';
    const proto = req.headers['x-forwarded-proto'] || 'https';
    res.write(`event: endpoint\ndata: ${proto}://${host}/messages\n\n`);
    clients.add(res);
    res.on('close', () => {
      log('[bridge] SSE client disconnected');
      clients.delete(res);
    });
    return;
  }

  // If plain GET on root, return info
  if (pathname === '/' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', name: 'flow-mcp', mode: 'streamable-http+sse', sseEndpoint: '/sse', messagesEndpoint: '/messages' }));
    return;
  }

  // POST requests (supports /messages, /sse, /mcp, or /)
  if (req.method === 'POST') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const trimmed = body.trim();
      log(`[http.post] path=${pathname} clients=${clients.size} body=${trimmed.slice(0, 150)}`);
      
      if (!child || !child.stdin) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('Service Unavailable');
        return;
      }

      let json = null;
      try {
        json = JSON.parse(trimmed);
      } catch (_) {}

      // Always format as a single-line JSON string followed by \n for StdioServerTransport
      const payload = json ? JSON.stringify(json) : trimmed.replace(/[\r\n]+/g, ' ');

      // If clients are connected via SSE and this is a post to /messages, use standard SSE return
      if (clients.size > 0 && pathname === '/messages') {
        child.stdin.write(payload + '\n');
        res.writeHead(202, { 'Content-Type': 'text/plain' });
        res.end('Accepted');
        return;
      }

      // Otherwise, handle as Streamable HTTP or direct JSON-RPC POST
      if (json && json.id !== undefined) {
        log(`[bridge] Queuing HTTP POST waiting for id=${json.id}`);
        pendingHttpRequests.set(json.id, res);
        pendingHttpRequests.set(String(json.id), res);
        
        const timer = setTimeout(() => {
          if (pendingHttpRequests.has(json.id)) {
            pendingHttpRequests.delete(json.id);
            pendingHttpRequests.delete(String(json.id));
            if (!res.writableEnded) {
              log(`[bridge] Direct HTTP POST timed out (id=${json.id})`);
              res.writeHead(504, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, error: { code: -32000, message: 'Request timed out' } }));
            }
          }
        }, 60000);

        res.on('close', () => {
          clearTimeout(timer);
          pendingHttpRequests.delete(json.id);
          pendingHttpRequests.delete(String(json.id));
        });
      }

      child.stdin.write(payload + '\n');

      // If notification (no id)
      if ((!json || json.id === undefined) && !res.writableEnded) {
        res.writeHead(202, { 'Content-Type': 'text/plain' });
        res.end('Accepted');
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
});

server.listen(port, '0.0.0.0', () => {
  log(`MCP SSE bridge listening on port ${port}`);
});
