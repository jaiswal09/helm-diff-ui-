const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const WORKSPACE_ROOT = __dirname;
const PUBLIC_DIR = path.join(__dirname, 'public');

function getPort() {
  const argIdx = process.argv.indexOf('--port');
  if (argIdx !== -1 && process.argv[argIdx + 1]) {
    const parsed = Number(process.argv[argIdx + 1]);
    if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) return parsed;
  }
  const envPort = Number(process.env.PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) return envPort;
  return 3000;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function listWorkspaceFiles() {
  const entries = fs.readdirSync(WORKSPACE_ROOT, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (ext !== '.md' && ext !== '.txt') continue;
    if (entry.name.toLowerCase() === 'readme.md') continue;

    const fullPath = path.join(WORKSPACE_ROOT, entry.name);
    const stat = fs.statSync(fullPath);
    files.push({
      name: entry.name,
      size: stat.size,
      mtime: stat.mtime.toISOString()
    });
  }
  files.sort((a, b) => b.mtime.localeCompare(a.mtime));
  return files;
}

function handleWorkspaceFileRead(reqUrl, res) {
  const name = reqUrl.searchParams.get('name') || '';
  const safeBase = path.basename(name);
  if (!safeBase || safeBase !== name) {
    return sendJson(res, 400, { error: 'Invalid file name.' });
  }
  const ext = path.extname(safeBase).toLowerCase();
  if (ext !== '.md' && ext !== '.txt') {
    return sendJson(res, 400, { error: 'Only .md and .txt files can be loaded from workspace.' });
  }
  const target = path.resolve(WORKSPACE_ROOT, safeBase);
  if (path.dirname(target) !== WORKSPACE_ROOT || !fs.existsSync(target)) {
    return sendJson(res, 404, { error: 'File not found.' });
  }
  const content = fs.readFileSync(target, 'utf8');
  return sendJson(res, 200, { name: safeBase, content });
}

function serveStatic(pathname, res) {
  const cleanPath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(PUBLIC_DIR, '.' + cleanPath);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== PUBLIC_DIR) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  const ext = path.extname(resolved).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
  fs.createReadStream(resolved).pipe(res);
}

function createServer() {
  return http.createServer((req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && reqUrl.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, workspace: WORKSPACE_ROOT });
    }
    if (req.method === 'GET' && reqUrl.pathname === '/api/workspace-files') {
      return sendJson(res, 200, { files: listWorkspaceFiles() });
    }
    if (req.method === 'GET' && reqUrl.pathname === '/api/workspace-file') {
      return handleWorkspaceFileRead(reqUrl, res);
    }
    if (req.method === 'GET') {
      return serveStatic(reqUrl.pathname, res);
    }

    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
  });
}

if (require.main === module) {
  const port = getPort();
  const server = createServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`Helm Diff UI running at http://localhost:${port}`);
    console.log(`Workspace folder: ${WORKSPACE_ROOT}`);
  });
}

module.exports = { createServer };
