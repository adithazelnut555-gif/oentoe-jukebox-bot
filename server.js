const http = require('http');
const fs = require('fs');
const path = require('path');
const {
  addPendingRequest,
  voteRequest,
  deletePendingRequest,
  deleteApprovedItem,
  skipCurrentTrack,
  toggleAutoDJ,
  getSummary,
} = require('./jukebox');

const PORT = Number(process.env.PORT || 3000);
const HOST_PIN = String(process.env.HOST_PIN || 'oentoe123');
const DATA_FILE = path.join(__dirname, 'queue.json');

const sseClients = new Set();
let autoTimer = null;
let lastKnownTrackKey = '';
let isAutoAdvancing = false;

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

function scheduleServerAutoAdvance() {
  if (autoTimer) {
    clearTimeout(autoTimer);
    autoTimer = null;
  }

  const sum = getSummary();
  const np = sum.nowPlaying;

  if (!np) {
    lastKnownTrackKey = '';
    if (sum.autoDJ) {
      autoTimer = setTimeout(async () => {
        if (isAutoAdvancing) return;
        isAutoAdvancing = true;
        try {
          await skipCurrentTrack();
          broadcastRealtime();
          scheduleServerAutoAdvance();
        } finally {
          isAutoAdvancing = false;
        }
      }, 2500);
    }
    return;
  }

  const trackKey = `${np.id || np.title}-${np.startedAt || np.approvedAt || ''}`;
  lastKnownTrackKey = trackKey;

  const durationSec = typeof np.durationSec === 'number' && np.durationSec > 5 ? np.durationSec : 180;
  const startedMs = Date.parse(np.startedAt || np.approvedAt || new Date().toISOString());
  const elapsedSec = Number.isFinite(startedMs) ? Math.max(0, (Date.now() - startedMs) / 1000) : 0;
  const remainingMs = Math.max(1200, (durationSec - elapsedSec + 1.5) * 1000);

  autoTimer = setTimeout(async () => {
    if (isAutoAdvancing) return;
    isAutoAdvancing = true;
    try {
      await skipCurrentTrack();
      broadcastRealtime();
      scheduleServerAutoAdvance();
    } finally {
      isAutoAdvancing = false;
    }
  }, remainingMs);
}

let lastMtimeMs = 0;
let syncDebounceTimer = null;

async function handleQueueFileChange() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const stat = fs.statSync(DATA_FILE);
    if (stat.mtimeMs === lastMtimeMs) return;
    lastMtimeMs = stat.mtimeMs;

    const sum = getSummary();
    // Jika belum ada lagu diputar dan ada antrean masuk dari WA, langsung tarik & putar
    if (!sum.nowPlaying && Array.isArray(sum.pending) && sum.pending.length > 0 && !isAutoAdvancing) {
      isAutoAdvancing = true;
      try {
        await skipCurrentTrack();
      } finally {
        isAutoAdvancing = false;
      }
    }

    const updated = getSummary();
    const key = updated.nowPlaying
      ? `${updated.nowPlaying.id || updated.nowPlaying.title}-${updated.nowPlaying.startedAt || updated.nowPlaying.approvedAt || ''}`
      : '';
    if (key !== lastKnownTrackKey) {
      scheduleServerAutoAdvance();
    }
    broadcastRealtime();
  } catch {}
}

try {
  fs.watch(path.dirname(DATA_FILE), (eventType, filename) => {
    if (!filename || filename === path.basename(DATA_FILE)) {
      clearTimeout(syncDebounceTimer);
      syncDebounceTimer = setTimeout(handleQueueFileChange, 80);
    }
  });
} catch {}

setInterval(handleQueueFileChange, 350);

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
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML_PAGE);
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    res.write(`data: ${JSON.stringify(getSummary())}\n\n`);
    sseClients.add(res);
    req.on('close', () => {
      sseClients.delete(res);
    });
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/status') {
    return sendJson(res, 200, getSummary());
  }

  if (req.method === 'POST') {
    const body = await readBody(req);
    if (!isAuthorized(req, body)) {
      return sendJson(res, 401, { error: 'PIN Host salah' });
    }

    if (urlPath === '/api/skip') {
      await skipCurrentTrack();
      scheduleServerAutoAdvance();
      broadcastRealtime();
      return sendJson(res, 200, { ok: true, summary: getSummary() });
    }

    if (urlPath === '/api/auto') {
      const autoDJ = toggleAutoDJ(typeof body.enabled === 'boolean' ? body.enabled : null);
      scheduleServerAutoAdvance();
      broadcastRealtime();
      return sendJson(res, 200, { ok: true, autoDJ, summary: getSummary() });
    }

    if (urlPath === '/api/req') {
      if (!body.query) return sendJson(res, 400, { error: 'query wajib diisi' });
      const item = addPendingRequest(String(body.query), body.requesterName || 'Web', body.requesterId || 'web');
      broadcastRealtime();
      return sendJson(res, 200, { ok: true, item, summary: getSummary() });
    }

    if (urlPath === '/api/vote') {
      const updated = voteRequest(Number(body.number), body.voterId || 'web');
      broadcastRealtime();
      return sendJson(res, 200, { ok: Boolean(updated), updated, summary: getSummary() });
    }

    if (urlPath === '/api/delete-pending') {
      const removed = deletePendingRequest(Number(body.number));
      broadcastRealtime();
      return sendJson(res, 200, { ok: Boolean(removed), removed, summary: getSummary() });
    }

    if (urlPath === '/api/delete-approved') {
      const removed = deleteApprovedItem(Number(body.index));
      broadcastRealtime();
      return sendJson(res, 200, { ok: Boolean(removed), removed, summary: getSummary() });
    }
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Oentoe Jukebox Realtime Host aktif di http://0.0.0.0:${PORT}`);
  scheduleServerAutoAdvance();
});
