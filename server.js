const http = require('http');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const {
  addPendingRequest,
  voteRequest,
  skipCurrentTrack,
  playManualTrackById,
  toggleAutoDJ,
  getSummary,
  resolveAudioStreamUrl,
  searchTracks,
  prefetchInBackground,
} = require('./jukebox');
const { startWaBot } = require('./wa-bot');

const PORT = Number(process.env.PORT || 3000);
const HOST_PIN = String(process.env.HOST_PIN || 'oentoe123');
const PUBLIC_HTML = path.join(__dirname, 'public', 'index.html');

const sseClients = new Set();
let autoTimer = null;
let lastTrackKey = '';
let isAdvancing = false;

function broadcastRealtime() {
  const payload = `data: ${JSON.stringify(getSummary())}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

async function advanceTrackSafe() {
  if (isAdvancing) return;
  isAdvancing = true;
  try {
    await skipCurrentTrack();
    broadcastRealtime();
    prefetchInBackground(() => broadcastRealtime());
  } finally {
    isAdvancing = false;
    scheduleAutoAdvance();
  prefetchInBackground(() => broadcastRealtime());
  }
}

function scheduleAutoAdvance() {
  if (autoTimer) {
    clearTimeout(autoTimer);
    autoTimer = null;
  }
  const sum = getSummary();
  const np = sum.nowPlaying;
  if (!np) {
    lastTrackKey = '';
    if (sum.autoDJ) {
      autoTimer = setTimeout(advanceTrackSafe, 2500);
    }
    return;
  }

  const key = `${np.id || ''}_${np.startedAt || ''}`;
  if (key !== lastTrackKey) {
    lastTrackKey = key;
  }

  const durSec = Number(np.duration || 0);
  const waitMs = (durSec > 5 && durSec < 7200) ? (durSec * 1000) : 180000;
  autoTimer = setTimeout(advanceTrackSafe, waitMs);
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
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

function isAuthorized(req, body) {
  const pin = req.headers['x-host-pin'] || (body && body.pin) || '';
  return String(pin) === HOST_PIN;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-host-pin',
    });
    res.end();
    return;
  }

  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && urlPath === '/') {
    const html = fs.existsSync(PUBLIC_HTML)
      ? fs.readFileSync(PUBLIC_HTML, 'utf8')
      : '<h1>Oentoe Jukebox</h1>';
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
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(getSummary()));
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/audio') {
    try {
      const sum = getSummary();
      const np = sum.nowPlaying;
      let target = np && np.streamUrl ? String(np.streamUrl).trim().split(/\r?\n/)[0].trim() : '';

      if (!target && np && np.url) {
        target = await resolveAudioStreamUrl(np.url);
      }
      if (!target && np && np.title) {
        const hits = await searchTracks(np.title);
        if (hits[0] && hits[0].url) target = await resolveAudioStreamUrl(hits[0].url);
      }

      if (!target || !/^https?:\/\//i.test(target)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Audio stream belum tersedia');
        return;
      }

      const headers = { 'User-Agent': 'Mozilla/5.0' };
      if (req.headers.range) headers.Range = req.headers.range;

      const upstream = await fetch(target, { headers });
      const resHeaders = { 'Accept-Ranges': 'bytes' };
      const ct = upstream.headers.get('content-type');
      const cl = upstream.headers.get('content-length');
      const cr = upstream.headers.get('content-range');
      if (ct) resHeaders['Content-Type'] = ct;
      if (cl) resHeaders['Content-Length'] = cl;
      if (cr) resHeaders['Content-Range'] = cr;

      res.writeHead(upstream.status, resHeaders);
      if (!upstream.body) {
        res.end();
        return;
      }
      Readable.fromWeb(upstream.body).pipe(res);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Gagal memutar stream audio: ' + err.message);
      }
    }
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/request') {
    const body = await readBody(req);
    const created = addPendingRequest(body);
    broadcastRealtime();
    res.writeHead(201, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(created));
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/vote') {
    const body = await readBody(req);
    const updated = voteRequest(body.id);
    broadcastRealtime();
    res.writeHead(updated ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(updated || { error: 'Not found' }));
    return;
  }


  if (req.method === 'POST' && urlPath === '/api/play-manual') {
    const body = await readBody(req);
    if (!isAuthorized(req, body)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'PIN salah' }));
      return;
    }
    const played = await playManualTrackById(body.id);
    broadcastRealtime();
    scheduleAutoAdvance();
    res.writeHead(played ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ nowPlaying: played, summary: getSummary() }));
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/skip') {
    const body = await readBody(req);
    if (!isAuthorized(req, body)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'PIN salah' }));
      return;
    }
    const next = await skipCurrentTrack();
    broadcastRealtime();
    scheduleAutoAdvance();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ nowPlaying: next, summary: getSummary() }));
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/autodj') {
    const body = await readBody(req);
    if (!isAuthorized(req, body)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'PIN salah' }));
      return;
    }
    const autoDJ = toggleAutoDJ();
    broadcastRealtime();
    scheduleAutoAdvance();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ autoDJ, summary: getSummary() }));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Oentoe Jukebox Realtime Host aktif di http://0.0.0.0:${PORT}`);
  scheduleAutoAdvance();
  if (typeof startWaBot === 'function') {
    startWaBot(() => {
      broadcastRealtime();
      scheduleAutoAdvance();
    }).catch((err) => console.error('[WA BOT INIT]', err.message));
  }
});
