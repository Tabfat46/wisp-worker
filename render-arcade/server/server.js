'use strict';
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');
const { Readable } = require('node:stream');

const PORT = Number(process.env.PORT || 10000);
const HOST = '0.0.0.0';
const ARCADE_FILE = path.join(__dirname, 'public', 'arcade-50.html');
const MAX_ARCADE_BYTES = 4 * 1024 * 1024;

const DOWNLOAD_WINDOW_MS = 60_000;
const MAX_DOWNLOADS_PER_IP = 6;
const ipDownloads = new Map();

function clientIp(req) {
  // Render supplies X-Forwarded-For at its edge. Fall back to the socket address locally.
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}
function allowDownload(ip) {
  const now = Date.now();
  const current = ipDownloads.get(ip);
  if (!current || now - current.start >= DOWNLOAD_WINDOW_MS) {
    ipDownloads.set(ip, { start: now, count: 1 });
    return true;
  }
  if (current.count >= MAX_DOWNLOADS_PER_IP) return false;
  current.count += 1;
  return true;
}
function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}
const GAME_SOURCES = {
  'drive-mad': {
    page: path.join(__dirname, 'public', 'games', 'drive-mad.html'),
    assetBase: 'https://cdn.jsdelivr.net/gh/genizy/dmad-poki@49b5ab6b987f5f3be58f9dae59c92e8fc1aab9b0/'
  },
  'rocketpult': {
    page: path.join(__dirname, 'public', 'games', 'rocketpult.html'),
    assetBase: 'https://cdn.jsdelivr.net/gh/bubbls/UGS-Assets@ec8266803033af2bafaaa27fde46d185a82c4eaa/rocketpult/'
  }
};

async function proxyGameAsset(req, res, url, gameId, relativePath) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      'access-control-allow-headers': 'Range, If-None-Match, If-Modified-Since',
      'access-control-max-age': '86400'
    });
    return res.end();
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return json(res, 405, { error: 'Only GET and HEAD are supported.' });
  }

  let segments;
  try {
    segments = relativePath.split('/').map(decodeURIComponent);
  } catch {
    return json(res, 400, { error: 'Invalid asset path.' });
  }
  const unsafe = segments.some(part => {
    if (!part || part === '.' || part === '..' || part.includes('/') || part.includes(String.fromCharCode(92))) return true;
    for (const ch of part) {
      const code = ch.charCodeAt(0);
      if (code < 32 || code === 127) return true;
    }
    return false;
  });
  if (!segments.length || unsafe) {
    return json(res, 400, { error: 'Invalid asset path.' });
  }

  const source = GAME_SOURCES[gameId];
  const target = new URL(segments.map(encodeURIComponent).join('/'), source.assetBase);
  target.search = url.search;

  const requestHeaders = {};
  if (req.headers.range) requestHeaders.Range = req.headers.range;
  if (req.headers['if-none-match']) requestHeaders['If-None-Match'] = req.headers['if-none-match'];
  if (req.headers['if-modified-since']) requestHeaders['If-Modified-Since'] = req.headers['if-modified-since'];

  try {
    const upstream = await fetch(target, {
      method: req.method,
      headers: requestHeaders,
      redirect: 'follow'
    });
    const headers = {
      'content-type': upstream.headers.get('content-type') || 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      'access-control-allow-origin': '*',
      'access-control-expose-headers': 'Content-Length, Content-Range, Accept-Ranges, ETag'
    };
    for (const name of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
      const value = upstream.headers.get(name);
      if (value) headers[name] = value;
    }
    headers['cache-control'] = upstream.ok
      ? 'public, max-age=86400'
      : 'no-store';
    res.writeHead(upstream.status, headers);
    if (req.method === 'HEAD' || !upstream.body) return res.end();
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (err) {
    console.error('Game asset proxy failed:', gameId, relativePath, err);
    if (!res.headersSent) json(res, 502, { error: 'The upstream game asset could not be fetched.' });
    else res.destroy(err);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, { ok: true, service: 'pixel-arcade-wss', protocol: 1 });
  if (req.method === 'GET' && url.pathname === '/') return json(res, 200, {
    service: 'Pixel Arcade file-transfer server',
    websocket: '/ws',
    health: '/healthz',
    gamePages: ['/games/drive-mad', '/games/rocketpult'],
    gameAssets: 'Only the pinned Drive Mad and Rocketpult CDN asset paths are proxied.'
  });

  const pathParts = url.pathname.split('/').filter(Boolean);
  const gameId = pathParts.length === 2 && pathParts[0] === 'games' && GAME_SOURCES[pathParts[1]]
    ? pathParts[1]
    : null;
  if (gameId && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const html = await fs.readFile(GAME_SOURCES[gameId].page);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
        'access-control-allow-origin': '*'
      });
      return req.method === 'HEAD' ? res.end() : res.end(html);
    } catch (err) {
      console.error('Game page read failed:', gameId, err);
      return json(res, 500, { error: 'The game page could not be read on the server.' });
    }
  }

  if (pathParts.length >= 3 && pathParts[0] === 'assets' && GAME_SOURCES[pathParts[1]]) {
    return proxyGameAsset(req, res, url, pathParts[1], pathParts.slice(2).join('/'));
  }

  return json(res, 404, { error: 'Not found' });
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
server.on('upgrade', (req, socket, head) => {
  let pathname = '';
  try { pathname = new URL(req.url || '/', 'http://localhost').pathname; } catch { socket.destroy(); return; }
  if (pathname !== '/ws') { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

wss.on('connection', (ws, req) => {
  const ip = clientIp(req);
  let downloadCount = 0;
  const send = (payload) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload)); };
  send({ type: 'hello', protocol: 1, name: 'Pixel Arcade Transfer Server', authRequired: false });
  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString('utf8')); } catch { send({ type: 'error', message: 'Invalid JSON message.' }); return; }
    if (!msg || typeof msg.type !== 'string') { send({ type: 'error', message: 'Message type is required.' }); return; }
    if (msg.type === 'ping') { send({ type: 'pong', at: Date.now() }); return; }
    if (msg.type === 'get_arcade') {
      downloadCount += 1;
      if (downloadCount > 3 || !allowDownload(ip)) { send({ type: 'error', message: 'Download limit reached. Wait one minute and try again.' }); return; }
      try {
        const buffer = await fs.readFile(ARCADE_FILE);
        if (buffer.byteLength > MAX_ARCADE_BYTES) { send({ type: 'error', message: 'The arcade package exceeds the transfer limit.' }); return; }
        send({ type: 'arcade_file', filename: 'arcade-50.html', mimeType: 'text/html; charset=utf-8', bytes: buffer.byteLength, content: buffer.toString('utf8') });
      } catch (err) {
        console.error('Arcade read failed:', err);
        send({ type: 'error', message: 'The arcade package could not be read on the server.' });
      }
      return;
    }
    send({ type: 'error', message: 'Unsupported request. This server only transfers the arcade package.' });
  });
});

// WebSocket protocol pings detect broken connections; idle services may still sleep on the free plan.
const heartbeat = setInterval(() => {
  const now = Date.now();
  for (const [ip, state] of ipDownloads) {
    if (now - state.start > DOWNLOAD_WINDOW_MS * 2) ipDownloads.delete(ip);
  }
  for (const ws of wss.clients) {
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }
}, 30000);
heartbeat.unref();
server.listen(PORT, HOST, () => console.log(`Pixel Arcade WSS server listening on ${HOST}:${PORT}`));
server.on('close', () => clearInterval(heartbeat));