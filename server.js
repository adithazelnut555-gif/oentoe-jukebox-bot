// Error dari library WA (mis. 500 saat retry pesan) tidak boleh mematikan server
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err && err.message ? err.message : err);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err && err.message ? err.message : err);
});

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const {
  addRequest,
  voteById,
  removeFromQueue,
  playManual,
  skipTrack,
  toggleAutoDJ,
  clearHistory,
  getSummary,
  resolveAudioStreamUrl,
  invalidateStream,
  getSkipSegments,
  searchTracks,
  prefetchInBackground,
} = require('./jukebox');
const { startWaBot } = require('./wa-bot');

const PORT = Number(process.env.PORT || 3000);
const HOST_PIN = String(process.env.HOST_PIN || 'oentoe123');
const PUBLIC_HTML = path.join(__dirname, 'public', 'index.html');

const clients = new Set();
let advanceTimer = null;
let skipLock = null; // promise skip yang sedang berjalan

function broadcast() {
  const msg = `data: ${JSON.stringify(getSummary())}\n\n`;
  for (const res of clients) {
    try {
      res.write(msg);
    } catch {
      clients.delete(res);
    }
  }
}

// Semua skip (timer, tombol, WA) lewat sini: tidak pernah jalan paralel
async function safeSkip(fromId) {
  if (skipLock) return skipLock;
  const np = getSummary().nowPlaying;
  // Klien melaporkan lagu yang sudah selesai, tapi server sudah pindah: abaikan
  if (fromId && np && String(np.id) !== String(fromId)) return np;
  skipLock = (async () => {
    try {
      return await skipTrack();
    } finally {
      skipLock = null;
    }
  })();
  return skipLock;
}

function armTimer() {
  if (advanceTimer) clearTimeout(advanceTimer);
  const sum = getSummary();
  const np = sum.nowPlaying;
  const dur = np && Number(np.duration || 0);
  // Cadangan saja (kalau tidak ada tab terbuka): durasi + 30 detik
  let waitMs = dur > 10 && dur < 7200 ? dur * 1000 + 30000 : 300000;
  // Tidak ada lagu tapi ada yang bisa diputar (Auto-DJ ON / antrean ada): mulai otomatis
  if (!np && (sum.autoDJ || sum.queueCount > 0)) waitMs = 4000;
  const armedId = np ? np.id : null;
  advanceTimer = setTimeout(async () => {
    try {
      const cur = getSummary().nowPlaying;
      if ((cur ? cur.id : null) === armedId) await safeSkip();
      broadcast();
    } catch (e) {
      console.error('[autoAdvance]', e.message);
    } finally {
      armTimer();
    }
  }, waitMs);
}

function readJson(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function authed(req, body) {
  const token = req.headers['x-host-pin'] || (body && body.pin) || '';
  return String(token) === HOST_PIN;
}

async function getUpstream(np, rangeHeader, force) {
  let target = '';
  if (!force && np.streamUrl) target = String(np.streamUrl).trim().split(/\r?\n/)[0].trim();
  if (!target && np.url) target = await resolveAudioStreamUrl(np.url, force);
  if (!target && np.title) {
    const hits = await searchTracks(np.title, 1);
    if (hits[0] && hits[0].url) target = await resolveAudioStreamUrl(hits[0].url, force);
  }
  if (!target || !/^https?:\/\//i.test(target)) return null;
  const headers = { 'User-Agent': 'Mozilla/5.0' };
  if (rangeHeader) headers.Range = rangeHeader;
  return fetch(target, { headers });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, x-host-pin',
      });
      res.end();
      return;
    }

    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/') {
      const html = fs.existsSync(PUBLIC_HTML) ? fs.readFileSync(PUBLIC_HTML, 'utf8') : '<h1>Oentoe Jukebox</h1>';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
      res.write(`data: ${JSON.stringify(getSummary())}\n\n`);
      clients.add(res);
      const hb = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {}
      }, 25000);
      req.on('close', () => {
        clearInterval(hb);
        clients.delete(res);
      });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/status') {
      send(res, 200, getSummary());
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/audio') {
      const np = getSummary().nowPlaying;
      if (!np) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Belum ada lagu');
        return;
      }
      try {
        let upstream = await getUpstream(np, req.headers.range, false);
        // Stream kedaluwarsa: resolve ulang sekali
        if (upstream && [403, 404, 410].includes(upstream.status)) {
          invalidateStream(np.url);
          upstream = await getUpstream(np, req.headers.range, true);
        }
        if (!upstream) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Stream audio belum tersedia');
          return;
        }

        const resHeaders = { 'Accept-Ranges': 'bytes' };
        for (const h of ['content-type', 'content-length', 'content-range']) {
          const v = upstream.headers.get(h);
          if (v) resHeaders[h] = v;
        }
        res.writeHead(upstream.status, resHeaders);
        if (!upstream.body) {
          res.end();
          return;
        }
        const nodeStream = Readable.fromWeb(upstream.body);
        nodeStream.on('error', () => res.destroy());
        res.on('close', () => nodeStream.destroy());
        nodeStream.pipe(res);
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Gagal memutar stream: ' + err.message);
        } else {
          res.destroy();
        }
      }
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/segments') {
      const v = new URL(req.url, 'http://x').searchParams.get('v') || '';
      send(res, 200, { segments: await getSkipSegments(v) });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/request') {
      const body = await readJson(req);
      try {
        const item = await addRequest(body);
        broadcast();
        armTimer();
        send(res, 201, item);
      } catch (e) {
        send(res, 404, { error: e.message });
      }
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/vote') {
      const body = await readJson(req);
      const updated = voteById(body.id);
      broadcast();
      send(res, updated ? 200 : 404, updated || { error: 'Not found' });
      return;
    }

    if (req.method === 'DELETE' && urlPath.startsWith('/api/queue/')) {
      if (!authed(req, {})) return send(res, 401, { error: 'PIN salah' });
      const ok = removeFromQueue(decodeURIComponent(urlPath.replace('/api/queue/', '')));
      broadcast();
      send(res, ok ? 200 : 404, { ok });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/play-manual') {
      const body = await readJson(req);
      if (!authed(req, body)) return send(res, 401, { error: 'PIN salah' });
      const track = await playManual(body.id);
      broadcast();
      armTimer();
      send(res, track ? 200 : 404, { nowPlaying: track, summary: getSummary() });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/skip') {
      const body = await readJson(req);
      if (!authed(req, body)) return send(res, 401, { error: 'PIN salah' });
      const track = await safeSkip(body.from);
      broadcast();
      armTimer();
      send(res, 200, { nowPlaying: track, summary: getSummary() });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/autodj') {
      const body = await readJson(req);
      if (!authed(req, body)) return send(res, 401, { error: 'PIN salah' });
      const autoDJ = toggleAutoDJ();
      broadcast();
      armTimer();
      send(res, 200, { autoDJ, summary: getSummary() });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/clear-history') {
      const body = await readJson(req);
      if (!authed(req, body)) return send(res, 401, { error: 'PIN salah' });
      clearHistory();
      broadcast();
      send(res, 200, { ok: true, summary: getSummary() });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  } catch (e) {
    console.error('[server]', e);
    if (!res.headersSent) send(res, 500, { error: e.message });
    else res.end();
  }
});

// WA bot memakai safeSkip yang sama supaya tidak bentrok dengan tab/timer
module.exports = { safeSkip };

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Oentoe Jukebox aktif di http://0.0.0.0:${PORT}`);
  armTimer();
  prefetchInBackground(() => broadcast());
  startWaBot(
    () => {
      broadcast();
      armTimer();
    },
    safeSkip
  ).catch((e) => console.error('[WA BOT]', e.message));
});
