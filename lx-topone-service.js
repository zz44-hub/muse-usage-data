// LX topone service v4 — multi-source fallback, maintainable.
// Order: XingHai (Kugou 320k / Migu) -> oiapi.net (Migu 128k, keyword direct)
//   -> HYW (shared key, Migu contentId) -> Luoyue v3 (QQ 320k, keyword -> songmid -> link).
// Luoyue added 2026-12-04 at the user's request ("加上"): the StellarWave
// source script he sent (anhe-player.loc.cc/sources/89b501e4bd.js, 星澜 v4.0.2)
// is an LX Music script, not a Songloft plugin, so it cannot be added as-is;
// only its 落月 QQ line is reused here, as a backup source.
// Verified 2026-12-04 19:53 CST, real songmid 0039MnYb0qxYhV (周杰伦 晴天,
// from QQ smartbox): v2 geturl returns 503 "系统运行错误！" (broken, skipped),
// v3 song/link returns code 0 with a real QQ stream URL, and the first 10 KB
// fetched from it is a valid MP3 (ID3 v2.3, MPEG Layer III, 320 kbps, 44.1 kHz).
// 128k (quality=6) also verified. QQ mid lookup uses the QQ smartbox endpoint
// (c.y.qq.com smartbox_new.fcg), which works from here; the full QQ search
// endpoint (client_search_cp) returns HTTP 500 from here and is not used.
// Each source is a small function; add/remove/swap sources by editing the SOURCES list.
// Maintenance note: third-party backends change often. If a source starts failing, disable it here
// and redeploy. The LX Music project (pdone/lx-music-source) is actively maintained — check it
// for new/updated source backends when something breaks.
const http = require('http');

const SONGLOFT = 'http://107.175.85.200:58091';
const GMD_SEARCH = SONGLOFT + '/api/v1/jsplugin/go-music-dl/api/search';
const XH_TOKEN_URL = 'https://yy1.zddyr.top/lx/api/token.php';
const XH_API = 'https://yy1.zddyr.top/lx/api/';
const HYW_KEY = '6C1F-53W0-GRKI-EVFG'; // public shared key from lx-music-source; may be revoked
const QQ_SMARTBOX = 'https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg';
const LUOYUE_V3 = 'https://api.vkeys.cn/music/tencent/song/link';
const PORT = 8082;
const FETCH_TIMEOUT_MS = 9000;

let adminToken = '';
let xhToken = '', xhTokenAt = 0;
const DEVICE_ID = 'lx-svc-' + Math.random().toString(36).slice(2, 10);

async function fetchJson(url, opts = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const r = await fetch(url, { ...opts, signal: c.signal });
    return await r.json().catch(() => ({}));
  } finally { clearTimeout(t); }
}

async function login(force) {
  if (adminToken && !force) return adminToken;
  const j = await fetchJson(SONGLOFT + '/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: process.env.SONGLOFT_ADMIN_PASSWORD || '' }) });
  adminToken = j.access_token || j.token || '';
  return adminToken;
}

async function gmdSearch(keyword) {
  let tok = await login();
  let j = await fetchJson(GMD_SEARCH, { method: 'POST', headers: { 'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ keyword, page: 1, limit: 10 }) });
  if (!j.results) {
    tok = await login(true);
    j = await fetchJson(GMD_SEARCH, { method: 'POST', headers: { 'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ keyword, page: 1, limit: 10 }) });
  }
  return j.results || [];
}

// ---------- Source 1: XingHai ----------
async function xhGetToken(force) {
  if (xhToken && Date.now() - xhTokenAt < 240000 && !force) return xhToken;
  try {
    const j = await fetchJson(`${XH_TOKEN_URL}?device_id=${DEVICE_ID}`, { headers: { 'User-Agent': 'lx-music', 'X-Client': 'XingHaiMusicSource/v3.2.22 (Linux)' } });
    const t = j && j.data && j.data.token;
    if (t) { xhToken = t; xhTokenAt = Date.now(); return xhToken; }
  } catch (e) { /* fall through */ }
  if (xhToken) return xhToken;
  throw new Error('xh token unavailable');
}

async function xinghai(keyword) {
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
        const tok = await xhGetToken();
        const res = await fetchJson(`${XH_API}?source=${src}&name=${encodeURIComponent(name)}&singer=${encodeURIComponent(singer)}&songmid=${encodeURIComponent(songmid)}&quality=${q}`, { headers: { 'User-Agent': 'lx-music', 'X-Token': tok, 'X-Client': 'XingHaiMusicSource/v3.2.22 (Linux)' } });
        if (res && res.code === 200 && res.url) {
          return { title: item.title, artist: item.artist || '', album: item.album || '', duration: item.duration || 0, cover_url: item.cover_url || '', url: res.url, source: 'xinghai-' + src + '-' + q };
        }
      } catch (e) { /* next */ }
    }
  }
  return null;
}

// ---------- Source 2: oiapi.net (Migu, keyword direct) ----------
function oiapiTitleOk(song, keyword) {
  if (!song) return false;
  const norm = s => String(s || '').replace(/\s+/g, '').toLowerCase();
  const want = norm(keyword.split(' ').pop()); // last token is usually the song title
  const got = norm(song);
  if (!got || !want) return false;
  if (got !== want) return false;
  if (/live|dj|伴奏|纯音乐|remix/i.test(song)) return false;
  return true;
}

async function oiapi(keyword) {
  for (let n = 1; n <= 3; n++) {
    try {
      const j = await fetchJson(`https://oiapi.net/api/MiGu_Music?msg=${encodeURIComponent(keyword)}&br=320&n=${n}`);
      const d = j && j.data;
      if (j && j.code === 1 && d && d.url && oiapiTitleOk(d.song, keyword)) {
        return { title: d.song, artist: d.singer || '', album: '', duration: 0, cover_url: '', url: d.url, source: 'oiapi-migu-128k' };
      }
    } catch (e) { /* next n */ }
  }
  return null;
}

// ---------- Source 3: HYW (shared key, needs Migu contentId) ----------
async function hyw(keyword) {
  const results = await gmdSearch(keyword);
  const migu = results.filter(r => r.source_data && r.source_data.source === 'migu');
  for (const item of migu.slice(0, 3)) {
    const sd = item.source_data;
    const songId = String(sd.id).split('|')[0];
    try {
      const j = await fetchJson(`https://103.79.184.97/api/music/url?songId=${encodeURIComponent(songId)}&platform=mg&source=mg&quality=320k&name=${encodeURIComponent(item.title)}&singer=${encodeURIComponent(item.artist || '')}&key=${HYW_KEY}`);
      if (j && j.code === 200 && j.url) {
        return { title: item.title, artist: item.artist || '', album: item.album || '', duration: item.duration || 0, cover_url: item.cover_url || '', url: j.url, source: 'hyw-migu-320k' };
      }
    } catch (e) { /* next */ }
  }
  return null;
}

// ---------- Source 4: Luoyue v3 (QQ, keyword -> songmid via QQ smartbox -> link) ----------
// Luoyue is a link resolver only: it needs a QQ songmid, which GoMusicDL search
// cannot provide (no QQ source configured, and QQ's full search API returns
// HTTP 500 from here). The QQ smartbox suggestion endpoint does return song
// mids and works from here, so it is used for the mid lookup. Only v3 is
// used: v2 geturl is currently broken (503 "系统运行错误！", verified twice
// with a real mid on 2026-12-04). Quality 8 = 320k, 6 = 128k.
function luoyueTitleOk(name, singer, keyword) {
  if (!name) return false;
  const norm = s => String(s || '').replace(/\s+/g, '').toLowerCase();
  const tokens = String(keyword || '').trim().split(/\s+/).filter(Boolean);
  const wantTitle = norm(tokens[tokens.length - 1] || '');
  if (!wantTitle || norm(name) !== wantTitle) return false;
  if (/live|dj|伴奏|纯音乐|remix/i.test(name)) return false;
  if (tokens.length > 1 && singer) {
    const wantSinger = norm(tokens.slice(0, -1).join(''));
    if (wantSinger && !norm(singer).includes(wantSinger) && !wantSinger.includes(norm(singer))) return false;
  }
  return true;
}

async function luoyue(keyword) {
  let cands = [];
  try {
    const sb = await fetchJson(
      `${QQ_SMARTBOX}?is_xml=0&format=json&key=${encodeURIComponent(keyword)}&g_tk=5381&loginUin=0&hostUin=0&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0`,
      { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://y.qq.com/' } }
    );
    const list = (sb && sb.data && sb.data.song && sb.data.song.itemlist) || [];
    cands = list.filter(it => it && it.mid && luoyueTitleOk(it.name, it.singer, keyword)).slice(0, 3);
  } catch (e) { /* no mid candidates */ }
  for (const cand of cands) {
    for (const q of [8, 6]) {
      try {
        const j = await fetchJson(`${LUOYUE_V3}?mid=${encodeURIComponent(cand.mid)}&quality=${q}`, { headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' } });
        const url = j && j.data && j.data.url;
        if (j && j.code === 0 && url && /^https?:\/\/[^/]*qqmusic\.qq\.com\//.test(url)) {
          return { title: cand.name, artist: cand.singer || '', album: '', duration: 0, cover_url: '', url, source: 'luoyue-qq-' + (q === 8 ? '320k' : '128k') };
        }
      } catch (e) { /* next quality / candidate */ }
    }
  }
  return null;
}

async function topone(keyword) {
  const attempts = [xinghai, oiapi, hyw, luoyue];
  for (const fn of attempts) {
    try {
      const hit = await fn(keyword);
      if (hit && hit.url) {
        return { code: 0, msg: 'ok', data: { title: hit.title, artist: hit.artist, album: hit.album, duration: hit.duration, cover_url: hit.cover_url, url: hit.url, plugin_entry_path: 'lx-xinghai', source_data: { source: hit.source } } };
      }
    } catch (e) { /* try next source */ }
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

server.listen(PORT, () => console.log(`lx-topone v4 (xinghai+oiapi+hyw+luoyue) listening on :${PORT}`));
