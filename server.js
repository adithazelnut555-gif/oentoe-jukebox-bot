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

const HTML_PAGE = `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Oentoe Jukebox - Realtime Host</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 16px; }
    .card { max-width: 720px; margin: 0 auto; background: #1e293b; border-radius: 14px; padding: 18px; box-shadow: 0 10px 30px rgba(0,0,0,0.35); }
    h1 { margin: 0 0 6px; font-size: 20px; }
    h2 { margin: 20px 0 10px; font-size: 13px; letter-spacing: 0.06em; color: #94a3b8; }
    .sub { color: #94a3b8; font-size: 13px; margin-bottom: 14px; }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; background: #15803d; color: #dcfce7; font-size: 11px; font-weight: 700; margin-bottom: 12px; }
    .pin-row { display: flex; gap: 8px; margin-bottom: 12px; }
    input { flex: 1; padding: 10px 12px; border-radius: 8px; border: 1px solid #334155; background: #0f172a; color: #f8fafc; }
    button { padding: 10px 14px; border: 0; border-radius: 8px; background: #2563eb; color: #fff; font-weight: 600; cursor: pointer; }
    button.secondary { background: #334155; color: #e2e8f0; }
    button.del { background: #dc2626; padding: 7px 11px; font-size: 12px; }
    .now { background: #0f172a; border: 1px solid #334155; border-radius: 12px; padding: 14px; margin-bottom: 14px; }
    .title { font-size: 16px; font-weight: 700; margin-bottom: 4px; }
    .meta { font-size: 13px; color: #94a3b8; margin-bottom: 10px; }
    audio { width: 100%; }
    .controls { display: flex; flex-wrap: wrap; gap: 8px; }
    ul { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 8px; }
    li { background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 10px 12px; display: flex; justify-content: space-between; align-items: center; gap: 10px; }
    .item-main { display: flex; flex-direction: column; }
    .item-title { font-weight: 600; font-size: 14px; }
    .item-sub { font-size: 12px; color: #94a3b8; }
    #status-toast { min-height: 18px; font-size: 12px; color: #38bdf8; margin-bottom: 10px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Oentoe Jukebox - Realtime Host</h1>
    <div class="sub">Jalan di backend • Request masuk dari WA (!req / !vote)</div>
    <div id="live-indicator" class="badge">REALTIME AKTIF</div>

    <div class="pin-row">
      <input id="pin-input" type="password" placeholder="PIN Host (default: oentoe123)" />
      <button class="secondary" onclick="savePin()">Simpan PIN</button>
    </div>

    <div id="status-toast"></div>

    <div class="now">
      <div id="np-title" class="title">Belum ada lagu diputar</div>
      <div id="np-meta" class="meta">Menunggu antrean atau Auto-DJ...</div>
      <audio id="player" controls autoplay></audio>
    </div>

    <div class="controls">
      <button onclick="skipTrack()">Skip / Next</button>
      <button class="secondary" onclick="toggleAuto()">Toggle Auto-DJ</button>
      <button class="secondary" onclick="refreshState()">Sync Sekarang</button>
    </div>

    <h2>ANTREAN LAGU AKTIF (URUTAN VOTE)</h2>
    <ul id="pending-list"></ul>
  </div>

  <script>
    const audioEl = document.getElementById('player');
    const toastEl = document.getElementById('status-toast');
    const liveEl = document.getElementById('live-indicator');
    const pinInput = document.getElementById('pin-input');
    let currentSrc = '';
    let busyAction = false;
    let userTargetVolume = 1.0;
    let fadeRafId = null;
    let isFadingOut = false;

    const savedPin = localStorage.getItem('oentoe_host_pin') || 'oentoe123';
    if (pinInput) pinInput.value = savedPin;

    function setToast(msg) {
      if (toastEl) toastEl.textContent = msg || '';
    }

    function savePin() {
      const val = (pinInput && pinInput.value ? pinInput.value : '').trim() || 'oentoe123';
      localStorage.setItem('oentoe_host_pin', val);
      setToast('PIN Host disimpan: ' + val);
    }

    function getPin() {
      return ((pinInput && pinInput.value) || localStorage.getItem('oentoe_host_pin') || 'oentoe123').trim();
    }

    async function api(url, body = null) {
      const headers = { 'Content-Type': 'application/json' };
      const pin = getPin();
      if (pin) headers['x-host-pin'] = pin;
      const opts = body
        ? { method: 'POST', headers, body: JSON.stringify({ ...body, pin }) }
        : { headers };
      const res = await fetch(url, opts);
      return res.json();
    }

    function escapeHtml(str) {
      return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function cancelFade() {
      if (fadeRafId) {
        cancelAnimationFrame(fadeRafId);
        fadeRafId = null;
      }
    }

    function fadeAudioTo(targetVol, durationMs = 1500) {
      return new Promise((resolve) => {
        if (!audioEl) return resolve();
        cancelFade();
        const clampedTarget = Math.max(0, Math.min(1, targetVol));
        const startVol = typeof audioEl.volume === 'number' ? audioEl.volume : 1;
        if (Math.abs(startVol - clampedTarget) < 0.01 || durationMs <= 0) {
          audioEl.volume = clampedTarget;
          return resolve();
        }
        const startTime = performance.now();
        function step(now) {
          const progress = Math.min(1, (now - startTime) / durationMs);
          const eased = progress < 0.5
            ? 4 * progress * progress * progress
            : 1 - Math.pow(-2 * progress + 2, 3) / 2;
          audioEl.volume = Math.max(0, Math.min(1, startVol + (clampedTarget - startVol) * eased));
          if (progress < 1) {
            fadeRafId = requestAnimationFrame(step);
          } else {
            fadeRafId = null;
            resolve();
          }
        }
        fadeRafId = requestAnimationFrame(step);
      });
    }

    if (audioEl && !audioEl.dataset.smoothBound) {
      audioEl.dataset.smoothBound = '1';

      audioEl.addEventListener('volumechange', () => {
        if (!isFadingOut && audioEl.volume >= 0.15) {
          userTargetVolume = audioEl.volume;
        }
      });

      audioEl.addEventListener('play', () => {
        isFadingOut = false;
        const target = (userTargetVolume && userTargetVolume >= 0.15) ? userTargetVolume : 1.0;
        userTargetVolume = target;
        audioEl.volume = 0.05;
        fadeAudioTo(target, 450);
      });

      audioEl.addEventListener('timeupdate', () => {
        if (!audioEl.duration || !Number.isFinite(audioEl.duration)) return;
        const remainingSec = audioEl.duration - audioEl.currentTime;
        if (remainingSec > 0 && remainingSec <= 0.45 && !isFadingOut && !audioEl.paused) {
          isFadingOut = true;
          fadeAudioTo(0, 350);
        }
      });

      audioEl.addEventListener('ended', async () => {
        if (isFadingOut) {
          await fadeAudioTo(0, 100);
        }
        isFadingOut = false;
        if (!busyAction) {
          await skipTrack(true);
        }
      });
    }

    function render(sum) {
      if (!sum || sum.error) return;
      const np = sum.nowPlaying;
      const npTitle = document.getElementById('np-title');
      const npMeta = document.getElementById('np-meta');

      if (np) {
        if (npTitle) npTitle.textContent = (np.title || 'Judul tidak diketahui') + (np.isAutoDJ ? ' [Auto-DJ]' : '');
        if (npMeta) {
          npMeta.textContent =
            (np.artist || 'YouTube') +
            ' • req: ' + (np.requestedBy || '-') +
            ' • Auto-DJ: ' + (sum.autoDJ ? 'ON' : 'OFF');
        }
        const playableUrl = np.streamUrl ? ('/api/audio?track=' + encodeURIComponent((np.id || '') + '_' + (np.startedAt || ''))) : '';
        if (playableUrl && playableUrl !== currentSrc && audioEl) {
          currentSrc = playableUrl;
          audioEl.src = playableUrl;
          audioEl.load();
          audioEl.play().catch(() => {});
        }
      } else {
        if (npTitle) npTitle.textContent = 'Belum ada lagu diputar';
        if (npMeta) npMeta.textContent = 'Auto-DJ: ' + (sum.autoDJ ? 'ON' : 'OFF') + ' • Menunggu antrean atau Auto-DJ...';
        currentSrc = '';
        if (audioEl) audioEl.removeAttribute('src');
      }

      const penUl = document.getElementById('pending-list');
      const queueItems = Array.isArray(sum.pending) ? sum.pending : [];
      if (penUl) {
        penUl.innerHTML = queueItems.length
          ? queueItems.map((p, idx) => (
              '<li>' +
                '<div class="item-main">' +
                  '<span class="item-title">#' + (p.number || (idx + 1)) + ' ' + escapeHtml(p.query || p.title || '') + '</span>' +
                  '<span class="item-sub">oleh ' + escapeHtml(p.requesterName || p.requestedBy || '-') + ' • ' + ((p.voters && p.voters.length) || p.votes || 0) + ' vote</span>' +
                '</div>' +
                '<div class="item-actions">' +
                  '<button class="del" onclick="delPending(' + (p.number || (idx + 1)) + ')">Hapus</button>' +
                '</div>' +
              '</li>'
            )).join('')
          : '<li><span>Belum ada antrean aktif</span></li>';
      }
    }

    async function refreshState() {
      try {
        const sum = await api('/api/status');
        if (sum && !sum.error) {
          render(sum);
          setToast('Status tersinkron.');
        } else {
          setToast(sum && sum.error ? sum.error : 'Gagal memuat status.');
        }
      } catch (err) {
        setToast('Gagal terhubung ke server: ' + err.message);
      }
    }

    async function skipTrack(fromEnded = false) {
      if (busyAction) return;
      busyAction = true;
      if (!fromEnded) setToast('Memutar lagu berikutnya...');
      try {
        if (audioEl && !audioEl.paused && audioEl.volume > 0.02) {
          isFadingOut = true;
          await fadeAudioTo(0, 300);
        }
        const res = await api('/api/skip', {});
        isFadingOut = false;
        if (res && res.summary) render(res.summary);
        setToast(res && res.ok ? 'Lagu berganti.' : ((res && res.error) || 'Tidak ada lagu berikutnya'));
      } catch (err) {
        isFadingOut = false;
        setToast('Error skip: ' + err.message);
      } finally {
        busyAction = false;
      }
    }

    async function toggleAuto() {
      if (busyAction) return;
      busyAction = true;
      setToast('Mengubah mode Auto-DJ...');
      try {
        const res = await api('/api/auto-dj', {});
        if (res && res.summary) render(res.summary);
        setToast(res && res.ok ? ('Auto-DJ: ' + (res.autoDJ ? 'ON' : 'OFF')) : ((res && res.error) || 'Gagal toggle Auto-DJ'));
      } catch (err) {
        setToast('Error Auto-DJ: ' + err.message);
      } finally {
        busyAction = false;
      }
    }

    async function delPending(num) {
      if (busyAction) return;
      busyAction = true;
      setToast('Menghapus antrean #' + num + '...');
      try {
        const res = await api('/api/delete-pending', { number: num });
        if (res && res.summary) render(res.summary);
        setToast(res && res.ok ? ('Antrean #' + num + ' dihapus.') : ((res && res.error) || 'Gagal menghapus antrean'));
      } catch (err) {
        setToast('Error hapus antrean: ' + err.message);
      } finally {
        busyAction = false;
      }
    }

    try {
      const es = new EventSource('/events');
      es.onopen = () => {
        if (liveEl) liveEl.textContent = 'REALTIME AKTIF';
      };
      es.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data);
          render(data);
        } catch {}
      };
      es.onerror = () => {
        if (liveEl) liveEl.textContent = 'RECONNECTING...';
      };
    } catch {}

    refreshState();
    setInterval(() => { if (!busyAction) refreshState(); }, 2000);
  </script>
</body>
</html>`;

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      if (raw.length > 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function isAuthorized(req, body = {}) {
  const expectedPin = String(process.env.HOST_PIN || 'oentoe123').trim();
  if (!expectedPin) return true;
  const headerPin = String(req.headers['x-host-pin'] || '').trim();
  const bodyPin = String((body && body.pin) || '').trim();
  return headerPin === expectedPin || bodyPin === expectedPin;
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
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML_PAGE);
    return;
  }


  if (req.method === 'GET' && urlPath === '/api/audio') {
    try {
      const sum = typeof getSummary === 'function' ? getSummary() : null;
      const np = sum && sum.nowPlaying ? sum.nowPlaying : null;
      let target = np && np.streamUrl ? String(np.streamUrl).trim().split(/\r?\n/)[0].trim() : '';
      if (!target && np && np.url && /^https?:\/\//i.test(np.url)) {
        const jb = require('./jukebox');
        if (typeof jb.resolveAudioStreamUrl === 'function') {
          const r = await jb.resolveAudioStreamUrl(np.url);
          if (typeof r === 'string') target = r.trim().split(/\r?\n/)[0].trim();
        }
      }
      if (!target || !/^https?:\/\//i.test(target)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Audio stream belum tersedia');
        return;
      }
      const headers = { 'User-Agent': 'Mozilla/5.0' };
      if (req.headers.range) headers.Range = req.headers.range;
      const upstream = await fetch(target, { headers });
      const resHeaders = {};
      const ct = upstream.headers.get('content-type');
      if (ct) resHeaders['Content-Type'] = ct;
      const cl = upstream.headers.get('content-length');
      if (cl) resHeaders['Content-Length'] = cl;
      const cr = upstream.headers.get('content-range');
      if (cr) resHeaders['Content-Range'] = cr;
      resHeaders['Accept-Ranges'] = 'bytes';
      res.writeHead(upstream.status, resHeaders);
      if (!upstream.body) {
        res.end();
        return;
      }
      const { Readable } = require('stream');
      Readable.fromWeb(upstream.body).pipe(res);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Gagal memuat audio: ' + err.message);
      }
    }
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
