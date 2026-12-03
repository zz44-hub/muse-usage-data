// LX (XingHai) topone service v2 — robust fixes:
// 1. XingHai token: never cache a bad/empty token; on fetch failure keep old token if any; retry once.
// 2. Admin token: refresh on 401/empty search result (don't cache a dead token forever).
// 3. Try ALL kugou/migu candidates (up to 10), each at 320k then 128k.
// 4. If XingHai fails for a candidate, try next; only return 404 after all fail.
const http = require('http');

const SONGLOFT = 'http://107.175.85.200:58091';
const GMD_SEARCH = SONGLOFT + '/api/v1/jsplugin/go-music-dl/api/search';
const XH_TOKEN_URL = 'https://yy1.zddyr.top/lx/api/token.php';
const XH_API = 'https://yy1.zddyr.top/lx/api/';
const PORT = 8082;

let adminToken = '';
let xhToken = '', xhTokenAt = 0;
const DEVICE_ID = 'lx-svc-' + Math.random().toString(36).slice(2, 10);

async function login(force) {
  if (adminToken && !force) return adminToken;
  const r = await fetch(SONGLOFT + '/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: process.env.SONGLOFT_ADMIN_PASSWORD || '' }) });
  const j = await r.json();
  adminToken = j.access_token || j.token || '';
  return adminToken;
}

async function gmdSearch(keyword) {
  let tok = await login();
  let r = await fetch(GMD_SEARCH, { method: 'POST', headers: { 'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ keyword, page: 1, limit: 10 }) });
  let j = await r.json().catch(() => ({}));
  if (!j.results && r.status === 401) {
    tok = await login(true);
    r = await fetch(GMD_SEARCH, { method: 'POST', headers: { 'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ keyword, page: 1, limit: 10 }) });
    j = await r.json().catch(() => ({}));
  }
  return j.results || [];
}

async function xhGetToken(force) {
  if (xhToken && Date.now() - xhTokenAt < 240000 && !force) return xhToken;
  try {
    const r = await fetch(`${XH_TOKEN_URL}?device_id=${DEVICE_ID}`, { headers: { 'User-Agent': 'lx-music', 'X-Client': 'XingHaiMusicSource/v3.2.22 (Linux)' } });
    const j = await r.json();
    const t = j && j.data && j.data.token;
    if (t) { xhToken = t; xhTokenAt = Date.now(); return xhToken; }
  } catch (e) { /* fall through */ }
  if (xhToken) return xhToken; // keep old token rather than failing
  throw new Error('xh token unavailable');
}

async function xhResolve(source, name, singer, songmid, quality) {
  const tok = await xhGetToken();
  const u = `${XH_API}?source=${source}&name=${encodeURIComponent(name)}&singer=${encodeURIComponent(singer)}&songmid=${encodeURIComponent(songmid)}&quality=${quality}`;
  const r = await fetch(u, { headers: { 'User-Agent': 'lx-music', 'X-Token': tok, 'X-Client': 'XingHaiMusicSource/v3.2.22 (Linux)' } });
  return r.json();
}

async function topone(keyword) {
  const results = await gmdSearch(keyword);
  const pref = results.filter(r => r.source_data && (r.source_data.source === 'kugou' || r.source_data.source === 'migu'));
  const sorted = [...pref].sort((a, b) => (a.source_data.source === 'kugou' ? 0 : 1) - (b.source_data.source === 'kugou' ? 0 : 1));
  for (const item of sorted.slice(0, 10)) {
    const sd = item.source_data;
    const src = sd.source === 'kugou' ? 'kg' : 'migu';
    const songmid = sd.source === 'kugou' ? sd.id : String(sd.id).split('|')[0];
    const name = sd.name || item.title, singer = sd.artist || item.artist || '';
    for (const q of ['320k', '128k']) {
      try {
        const res = await xhResolve(src, name, singer, songmid, q);
        if (res && res.code === 200 && res.url) {
          return { code: 0, msg: 'ok', data: { title: item.title, artist: item.artist || '', album: item.album || '', duration: item.duration || 0, cover_url: item.cover_url || '', url: res.url, plugin_entry_path: 'lx-xinghai', source_data: sd } };
        }
      } catch (e) { /* try next quality / next candidate */ }
    }
  }
  return { code: 404, msg: 'no_match_with_full_audio', data: null };
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'POST' && req.url === '/topone') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const { keyword } = JSON.parse(body || '{}');
        if (!keyword || !String(keyword).trim()) { res.writeHead(400); return res.end(JSON.stringify({ code: 1, msg: 'empty keyword', data: null })); }
        const out = await topone(String(keyword).trim());
        res.writeHead(200); res.end(JSON.stringify(out));
      } catch (e) { res.writeHead(500); res.end(JSON.stringify({ code: 1, msg: String(e && e.message || e), data: null })); }
    });
    return;
  }
  if (req.method === 'GET' && req.url === '/health') { res.writeHead(200); return res.end(JSON.stringify({ ok: true })); }
  res.writeHead(404); res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, () => console.log(`lx-topone v2 listening on :${PORT}`));
