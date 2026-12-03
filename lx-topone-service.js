// LX (XingHai) topone service — exposes a MIoT-compatible /topone endpoint.
// Flow: keyword -> GoMusicDL search (get Kugou/Migu id) -> XingHai backend (resolve direct CDN MP3 URL) -> return {code:0, data:{...}}.
// The returned URL is a DIRECT Kugou/Migu CDN MP3 link (no VPS proxy/transcode), so the speaker fetches it straight from China CDN.
const http = require('http');

const SONGLOFT = 'http://107.175.85.200:58091';
const GMD_SEARCH = SONGLOFT + '/api/v1/jsplugin/go-music-dl/api/search';
const XH_TOKEN_URL = 'https://yy1.zddyr.top/lx/api/token.php';
const XH_API = 'https://yy1.zddyr.top/lx/api/';
const PORT = 8082;

let adminToken = '';
let xhToken = '', xhTokenAt = 0;

async function login() {
  if (adminToken) return adminToken;
  const r = await fetch(SONGLOFT + '/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: process.env.SONGLOFT_ADMIN_PASSWORD || '' }) });
  const j = await r.json();
  adminToken = j.access_token || j.token || '';
  return adminToken;
}

async function gmdSearch(keyword) {
  const tok = await login();
  const r = await fetch(GMD_SEARCH, { method: 'POST', headers: { 'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ keyword, page: 1, limit: 10 }) });
  const j = await r.json();
  return j.results || [];
}

async function xhGetToken() {
  if (xhToken && Date.now() - xhTokenAt < 240000) return xhToken; // 4 min cache (token TTL 5 min)
  const device = 'lx-svc-' + Date.now().toString(36);
  const r = await fetch(`${XH_TOKEN_URL}?device_id=${device}`, { headers: { 'User-Agent': 'lx-music', 'X-Client': 'XingHaiMusicSource/v3.2.22 (Linux)' } });
  const j = await r.json();
  xhToken = j.data.token; xhTokenAt = Date.now();
  return xhToken;
}

async function xhResolve(source, name, singer, songmid, quality = '320k') {
  const tok = await xhGetToken();
  const u = `${XH_API}?source=${source}&name=${encodeURIComponent(name)}&singer=${encodeURIComponent(singer)}&songmid=${encodeURIComponent(songmid)}&quality=${quality}`;
  const r = await fetch(u, { headers: { 'User-Agent': 'lx-music', 'X-Token': tok, 'X-Client': 'XingHaiMusicSource/v3.2.22 (Linux)' } });
  return r.json();
}

async function topone(keyword) {
  const results = await gmdSearch(keyword);
  // Prefer Kugou (320k), then Migu. Skip others for now.
  const pref = results.filter(r => r.source_data && (r.source_data.source === 'kugou' || r.source_data.source === 'migu'));
  const sorted = [...pref].sort((a, b) => (a.source_data.source === 'kugou' ? 0 : 1) - (b.source_data.source === 'kugou' ? 0 : 1));
  for (const item of sorted.slice(0, 3)) {
    const sd = item.source_data;
    const src = sd.source === 'kugou' ? 'kg' : 'migu';
    // Kugou id is the hash; Migu id is "content_id|...|..." -> take first part
    const songmid = sd.source === 'kugou' ? sd.id : String(sd.id).split('|')[0];
    try {
      const res = await xhResolve(src, sd.name || item.title, sd.artist || item.artist, songmid, '320k');
      if (res && res.code === 200 && res.url) {
        return { code: 0, msg: 'ok', data: { title: item.title, artist: item.artist || '', album: item.album || '', duration: item.duration || 0, cover_url: item.cover_url || '', url: res.url, plugin_entry_path: 'lx-xinghai', source_data: sd } };
      }
    } catch (e) { /* try next */ }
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

server.listen(PORT, () => console.log(`lx-topone service listening on :${PORT}`));
