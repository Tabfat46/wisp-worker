'use strict';
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');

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
const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, { ok: true, service: 'pixel-arcade-wss', protocol: 1 });
  if (req.method === 'GET' && url.pathname === '/') return json(res, 200, { service: 'Pixel Arcade file-transfer server', websocket: '/ws', health: '/healthz', note: 'The arcade package is delivered over a public, read-only WebSocket endpoint.' });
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