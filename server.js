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
  searchTracks,
  prefetchInBackground,
} = require('./jukebox');
const { startWaBot } = require('./wa-bot');

const PORT = Number(process.env.PORT || 3000);
const HOST_PIN = String(process.env.HOST_PIN || 'oentoe123');
const PUBLIC_HTML = path.join(__dirname, 'public', 'index.html');

const clients = new Set();
let advanceTimer = null;
let advancing = false;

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

async function autoAdvance() {
  if (advancing) return;
  advancing = true;
  try {
    await skipTrack();
    broadcast();
  } finally {
    advancing = false;
    armTimer();
  }
}

function armTimer() {
  if (advanceTimer) {
    clearTimeout(advanceTimer);
    advanceTimer = null;
  }
  const sum = getSummary();
  const np = sum.nowPlaying;
  const dur = np && Number(np.duration || 0);
  const waitMs = dur > 10 && dur < 7200 ? dur * 1000 : 180000;
  advanceTimer = setTimeout(autoAdvance, waitMs);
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

function authed(req, body) {
  const token = req.headers['x-host-pin'] || (body && body.pin) || '';
  return String(token) === HOST_PIN;
}

const server = http.createServer(async (req, res) => {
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
    req.on('close', () => clients.delete(res));
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(getSummary()));
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/audio') {
    try {
      const np = getSummary().nowPlaying;
      let target = np && np.streamUrl ? String(np.streamUrl).trim().split(/\r?\n/)[0].trim() : '';

      if (!target && np && np.url) {
        target = await resolveAudioStreamUrl(np.url);
      }
      if (!target && np && np.title) {
        const hits = await searchTracks(np.title);
        if (hits[0] && hits[0].url) {
          target = await resolveAudioStreamUrl(hits[0].url);
        }
      }

      if (!target || !/^https?:\/\//i.test(target)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Stream audio belum tersedia');
        return;
      }

      const headers = { 'User-Agent': 'Mozilla/5.0' };
      if (req.headers.range) headers.Range = req.headers.range;

      const upstream = await fetch(target, { headers });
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
      Readable.fromWeb(upstream.body).pipe(res);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Gagal memutar stream: ' + err.message);
      }
    }
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/request') {
    const body = await readJson(req);
    const item = await addRequest(body);
    broadcast();
    res.writeHead(201, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(item));
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/vote') {
    const body = await readJson(req);
    const updated = voteById(body.id);
    broadcast();
    res.writeHead(updated ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(updated || { error: 'Not found' }));
    return;
  }

  if (req.method === 'DELETE' && urlPath.startsWith('/api/queue/')) {
    if (!authed(req, {})) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'PIN salah' }));
      return;
    }
    const id = decodeURIComponent(urlPath.replace('/api/queue/', ''));
    const ok = removeFromQueue(id);
    broadcast();
    res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok }));
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/play-manual') {
    const body = await readJson(req);
    if (!authed(req, body)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'PIN salah' }));
      return;
    }
    const track = await playManual(body.id);
    broadcast();
    armTimer();
    res.writeHead(track ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ nowPlaying: track, summary: getSummary() }));
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/skip') {
    const body = await readJson(req);
    if (!authed(req, body)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'PIN salah' }));
      return;
    }
    const track = await skipTrack();
    broadcast();
    armTimer();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ nowPlaying: track, summary: getSummary() }));
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/autodj') {
    const body = await readJson(req);
    if (!authed(req, body)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'PIN salah' }));
      return;
    }
    const autoDJ = toggleAutoDJ();
    broadcast();
    armTimer();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ autoDJ, summary: getSummary() }));
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/clear-history') {
    const body = await readJson(req);
    if (!authed(req, body)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'PIN salah' }));
      return;
    }
    clearHistory();
    broadcast();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, summary: getSummary() }));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Oentoe Jukebox aktif di http://0.0.0.0:${PORT}`);
  armTimer();
  prefetchInBackground(() => broadcast());
  if (typeof startWaBot === 'function') {
    startWaBot(() => {
      broadcast();
      armTimer();
    }).catch((e) => console.error('[WA BOT]', e.message));
  }
});
