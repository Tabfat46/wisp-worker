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
    assetBase: 'https://raw.githubusercontent.com/finalities/dmad-poki/49b5ab6b987f5f3be58f9dae59c92e8fc1aab9b0/'
  },
  'rocketpult': {
    page: path.join(__dirname, 'public', 'games', 'rocketpult.html'),
    assetBase: 'https://raw.githubusercontent.com/bubbls/UGS-Assets/ec8266803033af2bafaaa27fde46d185a82c4eaa/rocketpult/'
  }
};

function safeAssetPath(relativePath) {
  const queryAt = relativePath.indexOf('?');
  const pathname = queryAt < 0 ? relativePath : relativePath.slice(0, queryAt);
  const query = queryAt < 0 ? '' : relativePath.slice(queryAt);
  let parts;
  try { parts = pathname.split('/').map(decodeURIComponent); } catch { throw new Error('Invalid asset path.'); }
  if (!parts.length || parts.some(part => !part || part === '.' || part === '..' || part.includes('/') || part.includes(String.fromCharCode(92)) || /[\x00-\x1f\x7f]/.test(part))) throw new Error('Invalid asset path.');
  return parts.map(encodeURIComponent).join('/') + query;
}
function mimeFor(pathname, upstreamType) {
  if (upstreamType && !upstreamType.includes('application/octet-stream')) return upstreamType;
  const ext = pathname.split('.').pop().toLowerCase();
  return ({js:'text/javascript; charset=utf-8',css:'text/css; charset=utf-8',wasm:'application/wasm',json:'application/json',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',gif:'image/gif',svg:'image/svg+xml',ico:'image/x-icon',mp3:'audio/mpeg',ogg:'audio/ogg',opus:'audio/ogg',wav:'audio/wav',mp4:'video/mp4',webm:'video/webm',woff:'font/woff',woff2:'font/woff2',ttf:'font/ttf',xml:'application/xml',bin:'application/octet-stream',dat:'application/octet-stream'})[ext] || 'application/octet-stream';
}
async function fetchGameAsset(gameId, relativePath) {
  const source = GAME_SOURCES[gameId];
  if (!source) throw new Error('Unknown game.');
  const safePath = safeAssetPath(relativePath);
  const target = new URL(safePath, source.assetBase);
  const upstream = await fetch(target, { headers: { 'user-agent': 'Mozilla/5.0 PixelArcadeRender/1.0', 'accept': '*/*' }, redirect: 'follow', signal: AbortSignal.timeout(30000) });
  if (!upstream.ok) throw new Error('Upstream asset returned HTTP ' + upstream.status + '.');
  const bytes = Buffer.from(await upstream.arrayBuffer());
  if (bytes.byteLength > 32 * 1024 * 1024) throw new Error('Asset exceeds the 32 MB transfer limit.');
  return { bytes, mimeType: mimeFor(relativePath, upstream.headers.get('content-type')) };
}
async function prepareGamePage(gameId) {
  const source = GAME_SOURCES[gameId];
  if (!source) throw new Error('Unknown game.');
  let html = await fs.readFile(source.page, 'utf8');
  html = html.replace(/<base\b[^>]*>/gi, '');
  html = html.replace(/<(script|link|img|source|audio|video|track)\b([^>]*)>/gi, (tag, name, attrs) => {
    const lower = name.toLowerCase();
    const attr = lower === 'link' ? 'href' : 'src';
    const match = lower === 'link'
      ? attrs.match(/\s+href\s*=\s*(?:"([^"]*)"|'([^']*)')/i)
      : attrs.match(/\s+src\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    if (!match) return tag;
    if (lower === 'link' && !/\bstylesheet\b/i.test(attrs)) return '';
    const value = match[1] !== undefined ? match[1] : match[2];
    if (/^(data:|blob:|#|javascript:)/i.test(value)) return tag;
    if (lower === 'script' && /register-sw\.js(?:[?#]|$)/i.test(value)) return '';
    const nextAttrs = attrs.replace(match[0], ' data-wss-' + attr + '="' + value.replace(/&/g, '&amp;').replace(/"/g, '&quot;') + '"');
    return '<' + name + nextAttrs + '>';
  });
  const bootstrap = '<script>' + String.raw` 
(()=>{'use strict';
const GAME_ID='__GAME_ID__', BASE='https://pixel-arcade.invalid/'+GAME_ID+'/';
const pending=new Map(),assetCache=new Map();let serial=0;
function assetPath(input){let u;try{u=new URL(typeof input==='string'?input:input.url,BASE)}catch{return null}if(u.hostname!=='pixel-arcade.invalid'||!u.pathname.startsWith('/'+GAME_ID+'/'))return null;return u.pathname.slice(('/'+GAME_ID+'/').length)+u.search}
function request(path){if(assetCache.has(path))return assetCache.get(path);const promise=new Promise((resolve,reject)=>{const requestId=GAME_ID+'-'+(++serial)+'-'+Math.random().toString(36).slice(2);pending.set(requestId,{resolve,reject});parent.postMessage({type:'pixel-arcade-asset-request',requestId,gameId:GAME_ID,path},'*');setTimeout(()=>{if(pending.has(requestId)){pending.delete(requestId);assetCache.delete(path);reject(new Error('Asset request timed out: '+path))}},45000)});assetCache.set(path,promise);promise.catch(()=>assetCache.delete(path));return promise}
window.addEventListener('message',event=>{const m=event.data;if(!m||m.type!=='pixel-arcade-asset-response'||!pending.has(m.requestId))return;const p=pending.get(m.requestId);pending.delete(m.requestId);if(m.error){p.reject(new Error(m.error));return}try{const raw=atob(m.base64||''),bytes=new Uint8Array(raw.length);for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);p.resolve({bytes,mimeType:m.mimeType||'application/octet-stream'})}catch(e){p.reject(e)}});
const nativeFetch=window.fetch.bind(window);
window.fetch=function(input,init){const path=assetPath(input);if(path===null)return nativeFetch(input,init);return request(path).then(r=>new Response(r.bytes,{status:200,headers:{'content-type':r.mimeType}}))};
class RelayXHR{
 constructor(){this.readyState=0;this.status=0;this.statusText='';this.responseType='';this.response=null;this.responseText='';this.responseURL='';this.onreadystatechange=null;this.onload=null;this.onerror=null;this.onprogress=null;this._listeners={};}
 open(method,url,async=true){this._method=method;this._url=url;this._async=async!==false;this.readyState=1;this._fire('readystatechange')}
 setRequestHeader(){}
 getResponseHeader(k){return k.toLowerCase()==='content-type'?this._mime:null}
 getAllResponseHeaders(){return this._mime?'content-type: '+this._mime+'\\r\\n':''}
 addEventListener(k,fn){(this._listeners[k] ||= []).push(fn)}
 removeEventListener(k,fn){this._listeners[k]=(this._listeners[k]||[]).filter(x=>x!==fn)}
 _fire(k){if(typeof this['on'+k]==='function')this['on'+k]({type:k,target:this});for(const fn of this._listeners[k]||[])fn({type:k,target:this})}
 send(){const path=assetPath(this._url);if(path===null){this._fire('error');return}request(path).then(r=>{this.status=200;this.statusText='OK';this._mime=r.mimeType;this.responseURL=this._url;this.readyState=2;this._fire('readystatechange');this.readyState=3;this._fire('readystatechange');if(this.responseType==='arraybuffer'){this.response=r.bytes.buffer.slice(r.bytes.byteOffset,r.bytes.byteOffset+r.bytes.byteLength)}else if(this.responseType==='blob'){this.response=new Blob([r.bytes],{type:r.mimeType})}else if(this.responseType==='json'){this.response=JSON.parse(new TextDecoder().decode(r.bytes))}else{this.responseText=new TextDecoder().decode(r.bytes);this.response=this.responseText}this.readyState=4;this._fire('readystatechange');this._fire('load');this._fire('loadend')}).catch(()=>{this.status=0;this.readyState=4;this._fire('readystatechange');this._fire('error');this._fire('loadend')})}
 abort(){this.readyState=0;this._fire('abort')}
}
window.XMLHttpRequest=RelayXHR;
function relaySrcProperty(proto){
 const descriptor=Object.getOwnPropertyDescriptor(proto,'src');
 if(!descriptor||!descriptor.set||!descriptor.get)return;
 Object.defineProperty(proto,'src',{configurable:true,enumerable:descriptor.enumerable,get(){return descriptor.get.call(this)},set(value){const path=assetPath(value);if(path===null){descriptor.set.call(this,value);return}request(path).then(r=>descriptor.set.call(this,URL.createObjectURL(new Blob([r.bytes],{type:r.mimeType})))).catch(e=>console.error('Dynamic game asset relay failed',path,e))}});
}
if(window.HTMLImageElement)relaySrcProperty(HTMLImageElement.prototype);
if(window.HTMLMediaElement)relaySrcProperty(HTMLMediaElement.prototype);
if(window.HTMLSourceElement)relaySrcProperty(HTMLSourceElement.prototype);
if(window.HTMLScriptElement)relaySrcProperty(HTMLScriptElement.prototype);
if(window.HTMLLinkElement){
 const linkDescriptor=Object.getOwnPropertyDescriptor(HTMLLinkElement.prototype,'href');
 if(linkDescriptor&&linkDescriptor.set)Object.defineProperty(HTMLLinkElement.prototype,'href',{configurable:true,enumerable:linkDescriptor.enumerable,get(){return linkDescriptor.get.call(this)},set(value){const path=assetPath(value);if(path===null){linkDescriptor.set.call(this,value);return}request(path).then(async r=>{let css=new TextDecoder().decode(r.bytes);css=await cssWithRelays(css,path.split('?')[0]);linkDescriptor.set.call(this,URL.createObjectURL(new Blob([css],{type:'text/css'})))}).catch(e=>console.error('Dynamic stylesheet relay failed',path,e))}});
}
async function cssWithRelays(text,basePath){const matches=[...text.matchAll(/url\((['"]?)(.*?)\1\)/gi)];for(const m of matches){const raw=m[2].trim();if(!raw||/^(data:|blob:|#|https?:|\/\/)/i.test(raw))continue;try{const path=new URL(raw,'https://pixel-arcade.invalid/'+GAME_ID+'/'+basePath).pathname.slice(('/'+GAME_ID+'/').length);const r=await request(path);const blob=URL.createObjectURL(new Blob([r.bytes],{type:r.mimeType}));text=text.replace(m[0],'url("'+blob+'")')}catch(e){console.warn('CSS asset relay failed',raw,e)}}return text}
async function loadResources(){
 const links=[...document.querySelectorAll('link[data-wss-href]')];
 for(const el of links){const raw=el.getAttribute('data-wss-href');try{const path=assetPath(raw);if(path===null)continue;const r=await request(path);let css=new TextDecoder().decode(r.bytes);css=await cssWithRelays(css,path.split('?')[0]);el.href=URL.createObjectURL(new Blob([css],{type:'text/css'}));el.removeAttribute('data-wss-href')}catch(e){console.error('Stylesheet relay failed',raw,e)}}
 const scripts=[...document.querySelectorAll('script[data-wss-src]')];
 for(const el of scripts){const raw=el.getAttribute('data-wss-src');try{const path=assetPath(raw);if(path===null)continue;const r=await request(path);const script=document.createElement('script');script.textContent=new TextDecoder().decode(r.bytes);el.replaceWith(script)}catch(e){console.error('Script relay failed',raw,e);el.remove()}}
 const media=[...document.querySelectorAll('[data-wss-src]')];
 for(const el of media){const raw=el.getAttribute('data-wss-src');try{const path=assetPath(raw);if(path===null)continue;const r=await request(path);el.src=URL.createObjectURL(new Blob([r.bytes],{type:r.mimeType}));el.removeAttribute('data-wss-src')}catch(e){console.error('Media relay failed',raw,e)}}
 document.removeEventListener('DOMContentLoaded',holdReady,true);window.removeEventListener('load',holdLoad,true);document.dispatchEvent(new Event('DOMContentLoaded',{bubbles:true}));window.dispatchEvent(new Event('load'));
}
const holdReady=e=>{e.stopImmediatePropagation();loadResources().catch(err=>console.error('WSS game loader failed',err))},holdLoad=e=>e.stopImmediatePropagation();
document.addEventListener('DOMContentLoaded',holdReady,true);
window.addEventListener('load',holdLoad,true);
})();`.replace('__GAME_ID__', gameId) + '</script>';
  html = html.replace(/<head\b[^>]*>/i, match => match + '<base href="https://pixel-arcade.invalid/' + gameId + '/">' + bootstrap);
  return html;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, { ok: true, service: 'pixel-arcade-wss', protocol: 2 });
  if (req.method === 'GET' && url.pathname === '/') return json(res, 200, {
    service: 'Pixel Arcade file-transfer server',
    websocket: '/ws',
    health: '/healthz',
    gameDelivery: 'Game pages and all game assets are delivered only over the persistent /ws connection.'
  });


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
  let assetRequests = 0;
  const send = (payload) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload)); };
  send({ type: 'hello', protocol: 2, name: 'Pixel Arcade WSS Relay', authRequired: false });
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
      } catch (err) { console.error('Arcade read failed:', err); send({ type: 'error', message: 'The arcade package could not be read on the server.' }); }
      return;
    }
    if (msg.type === 'get_game_page') {
      const gameId = msg.gameId;
      if (!GAME_SOURCES[gameId] || typeof msg.requestId !== 'string') { send({type:'game_page',requestId:msg.requestId,error:'Unknown game.'}); return; }
      try { const html = await prepareGamePage(gameId); send({type:'game_page',requestId:msg.requestId,gameId,html}); }
      catch(err){ console.error('Game page relay failed:',gameId,err); send({type:'game_page',requestId:msg.requestId,error:'The game page could not be prepared on Render.'}); }
      return;
    }
    if (msg.type === 'get_game_asset') {
      assetRequests += 1;
      if (assetRequests > 500 || !GAME_SOURCES[msg.gameId] || typeof msg.requestId !== 'string' || typeof msg.path !== 'string' || msg.path.length > 1024) {
        send({type:'asset_response',requestId:msg.requestId,error:'Invalid request or per-connection asset limit reached.'}); return;
      }
      try {
        const result = await fetchGameAsset(msg.gameId,msg.path);
        send({type:'asset_response',requestId:msg.requestId,gameId:msg.gameId,mimeType:result.mimeType,base64:result.bytes.toString('base64')});
      } catch(err) { console.error('WSS game asset relay failed:',msg.gameId,msg.path,err.message); send({type:'asset_response',requestId:msg.requestId,error:err.message||'The game asset could not be fetched by Render.'}); }
      return;
    }
    send({ type: 'error', message: 'Unsupported request. Use get_arcade, get_game_page, or get_game_asset.' });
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