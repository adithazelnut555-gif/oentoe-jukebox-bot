const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const DATA_FILE = path.join(__dirname, 'queue.json');
const YT_TIMEOUT = 20000;

const DEFAULT_STATE = {
  nowPlaying: null,
  queue: [],
  playedHistory: [],
  autoDJ: true,
  fallbackQueries: [
    'lofi hip hop chill beats mix',
    'acoustic guitar instrumental relax',
    'city pop chill instrumental',
    'indie chill vibes playlist',
  ],
};

const streamCache = new Map();
const searchCache = new Map();
let bgBusy = false;

function normalizeKey(track) {
  if (!track) return '';
  const idPart = String(track.id || '').trim().toLowerCase();
  const urlPart = String(track.url || '').trim().toLowerCase();
  const titlePart = String(track.title || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return idPart || urlPart || titlePart;
}

// Auto-DJ = lagu cadangan. Kalau sudah di-vote manusia, naik jadi setara request.
function isAuto(item) {
  return !!item && item.requestedBy === 'Auto-DJ' && Number(item.votes || 0) < 1;
}

// Request selalu di atas Auto-DJ. Antar request: vote terbanyak, lalu yang lebih dulu masuk.
function orderedQueue(state) {
  return state.queue.slice().sort((a, b) => {
    const ta = isAuto(a) ? 1 : 0;
    const tb = isAuto(b) ? 1 : 0;
    if (ta !== tb) return ta - tb;
    const dv = Number(b.votes || 0) - Number(a.votes || 0);
    if (dv) return dv;
    return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  });
}

function loadState() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      const init = JSON.parse(JSON.stringify(DEFAULT_STATE));
      saveState(init);
      return init;
    }
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const mergedQueue = [
      ...(Array.isArray(raw.queue) ? raw.queue : []),
      ...(Array.isArray(raw.approvedQueue) ? raw.approvedQueue : []),
      ...(Array.isArray(raw.pending) ? raw.pending : []),
    ];
    const seen = new Set();
    const queue = mergedQueue.filter((item) => {
      const k = normalizeKey(item) || String(item.id || Math.random());
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    return {
      nowPlaying: raw.nowPlaying || null,
      queue: queue.filter((i) => !(isAuto(i) && BAD_TITLE.test(String(i.title || '')))),
      playedHistory: Array.isArray(raw.playedHistory) ? raw.playedHistory : [],
      autoDJ: typeof raw.autoDJ === 'boolean' ? raw.autoDJ : true,
      fallbackQueries:
        Array.isArray(raw.fallbackQueries) && raw.fallbackQueries.length
          ? raw.fallbackQueries
          : DEFAULT_STATE.fallbackQueries.slice(),
    };
  } catch {
    return JSON.parse(JSON.stringify(DEFAULT_STATE));
  }
}

// Tulis atomik (tmp lalu rename) supaya queue.json tidak rusak kalau proses mati di tengah
function saveState(state) {
  try {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    console.error('[saveState]', e.message);
  }
}

function historyIndex(state, track) {
  const key = normalizeKey(track);
  if (!key) return -1;
  const hist = Array.isArray(state.playedHistory) ? state.playedHistory : [];
  return hist.findIndex((h) => h.key === key);
}

function wasAlreadyPlayed(state, track) {
  return historyIndex(state, track) !== -1;
}

function markPlayed(state, track) {
  if (!track) return;
  const key = normalizeKey(track);
  if (!key) return;
  state.playedHistory = (Array.isArray(state.playedHistory) ? state.playedHistory : []).filter(
    (h) => h.key !== key
  );
  state.playedHistory.push({
    key,
    id: track.id || '',
    by: track.requestedBy || '',
    title: track.title || 'Untitled',
    url: track.url || '',
    playedAt: new Date().toISOString(),
  });
  if (state.playedHistory.length > 500) state.playedHistory = state.playedHistory.slice(-500);
}

function runCmd(bin, args, timeoutMs = YT_TIMEOUT) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 * 6 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || err.message || 'Command failed').trim()));
        return;
      }
      resolve(String(stdout || '').trim());
    });
  });
}

function ytBins() {
  return process.platform === 'win32' ? ['yt-dlp.exe', 'yt-dlp'] : ['yt-dlp'];
}

async function resolveAudioStreamUrl(url, force = false) {
  if (!url || !/^https?:\/\//i.test(url)) return '';
  const cached = streamCache.get(url);
  if (!force && cached && Date.now() - cached.ts < 1000 * 60 * 20) return cached.streamUrl;

  const args = ['-f', 'bestaudio[ext=m4a]/bestaudio/best', '-g', '--no-playlist', '--no-warnings', url];
  for (const bin of ytBins()) {
    try {
      const out = await runCmd(bin, args);
      const line = out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => /^https?:\/\//i.test(s));
      if (line) {
        streamCache.set(url, { streamUrl: line, ts: Date.now() });
        return line;
      }
    } catch (e) {
      console.error('[yt-dlp resolve]', e.message.slice(0, 200));
    }
  }
  return '';
}

// Dipanggil server kalau upstream menolak (403/410): buang stream lama
function invalidateStream(url) {
  if (url) streamCache.delete(url);
  const state = loadState();
  if (state.nowPlaying && state.nowPlaying.url === url) {
    delete state.nowPlaying.streamUrl;
    saveState(state);
  }
}

async function searchTracks(query, count = 5) {
  const q = String(query || '').trim();
  if (!q) return [];
  const key = q.toLowerCase() + '|' + count;
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.ts < 1000 * 60 * 15) return cached.items;

  const args = [`ytsearch${count}:${q}`, '--dump-single-json', '--flat-playlist', '--no-warnings'];
  for (const bin of ytBins()) {
    try {
      const out = await runCmd(bin, args);
      const parsed = JSON.parse(out);
      const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
      const items = entries
        .map((item, idx) => ({
          id: item.id || `${Date.now()}_${idx}`,
          title: item.title || 'Untitled Track',
          url: item.webpage_url || item.url || (item.id ? `https://www.youtube.com/watch?v=${item.id}` : ''),
          duration: Number(item.duration || 0),
          channel: item.channel || item.uploader || '',
          query: q,
        }))
        .filter((i) => i.url);
      if (items.length) {
        searchCache.set(key, { items, ts: Date.now() });
        return items;
      }
    } catch (e) {
      console.error('[yt-dlp search]', e.message.slice(0, 200));
    }
  }
  return [];
}


// ---------- Pilih versi audio bersih (tanpa skit/omongan) ----------
function cleanScore(t, i = 0, query = '') {
  const title = String(t.title || '');
  const ch = String(t.channel || '');
  const q = String(query || '').toLowerCase();
  let sc = -i * 0.6;
  if (/- topic$/i.test(ch)) sc += 4; // kanal audio otomatis YouTube: tanpa intro/omongan
  if (/\b(official audio|audio|lyrics?|lirik|visualizer)\b/i.test(title)) sc += 3;
  if (/\b(official (music )?video|mv|video clip|klip)\b/i.test(title)) sc -= 1.5;
  for (const w of ['live', 'cover', 'reaction', 'karaoke', 'tutorial', 'remix', 'slowed', 'instrumental', 'acoustic']) {
    if (new RegExp('\\b' + w + '\\b', 'i').test(title) && !q.includes(w)) sc -= 5;
  }
  return sc;
}

// Bagian "non-musik" (omongan/intro) dari komunitas SponsorBlock; klien melewatinya
const segCache = new Map();
async function getSkipSegments(videoId) {
  if (!/^[\w-]{11}$/.test(videoId || '')) return [];
  const c = segCache.get(videoId);
  if (c && Date.now() - c.ts < 6 * 3600 * 1000) return c.segs;
  let segs = [];
  try {
    const ctl = new AbortController();
    const tm = setTimeout(() => ctl.abort(), 4000);
    const r = await fetch(
      `https://sponsor.ajay.app/api/skipSegments?videoID=${videoId}&category=music_offtopic`,
      { signal: ctl.signal }
    );
    clearTimeout(tm);
    if (r.ok) {
      const j = await r.json();
      segs = (Array.isArray(j) ? j : [])
        .filter((x) => !x.actionType || x.actionType === 'skip')
        .map((x) => x.segment)
        .filter((x) => Array.isArray(x) && x[1] > x[0]);
    }
  } catch {}
  segCache.set(videoId, { segs, ts: Date.now() });
  return segs;
}

// ---------- Auto-DJ discovery: relevan + viral ----------
const BAD_TITLE = /\b(cover|covered|hololive|nijisanji|vtuber|nightcore|8d audio|meme|asmr|full album|reaction|tutorial|karaoke|compilation|podcast|interview|trailer|news|live ?stream|1 hour|2 hours|10 hours|sound effect)\b/i;

function viralQueries() {
  const y = new Date().getFullYear();
  return [
    `lagu viral tiktok ${y}`,
    `lagu indonesia terbaru ${y}`,
    `top hits indonesia ${y}`,
    `lagu populer minggu ini`,
    `trending music indonesia`,
    `lagu galau viral ${y}`,
    `top global hits ${y}`,
    `lagu hits ${y} playlist`,
  ];
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// YouTube Mix (radio) dari satu lagu: hasilnya lagu-lagu yang relevan dengan seed
async function mixTracks(videoId) {
  const key = 'mix:' + videoId;
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.ts < 1000 * 60 * 30) return cached.items;
  const args = [
    `https://www.youtube.com/watch?v=${videoId}&list=RD${videoId}`,
    '--dump-single-json', '--flat-playlist', '--no-warnings', '--playlist-end', '15',
  ];
  for (const bin of ytBins()) {
    try {
      const parsed = JSON.parse(await runCmd(bin, args));
      const items = (Array.isArray(parsed.entries) ? parsed.entries : [])
        .filter((e) => e && e.id)
        .map((e) => ({
          id: e.id,
          title: e.title || 'Untitled Track',
          url: `https://www.youtube.com/watch?v=${e.id}`,
          duration: Number(e.duration || 0),
        }));
      if (items.length) {
        searchCache.set(key, { items, ts: Date.now() });
        return items;
      }
    } catch (e) {
      console.error('[yt-dlp mix]', e.message.slice(0, 200));
    }
  }
  return [];
}

async function discoverTracks(state, allowPlayed = false) {
  const seeds = (state.playedHistory || [])
    .filter((h) => h.by && h.by !== 'Auto-DJ' && /^[\w-]{11}$/.test(h.id || ''))
    .slice(-5);
  const taken = new Set(
    [...state.queue, state.nowPlaying].filter(Boolean).map((t) => normalizeKey(t))
  );

  // 50% relevan dengan request terakhir, 50% viral; chill hanya cadangan
  const order = seeds.length && Math.random() < 0.5
    ? ['related', 'viral', 'chill']
    : seeds.length ? ['viral', 'related', 'chill'] : ['viral', 'chill'];

  for (const src of order) {
    let items = [];
    let longOk = false;
    if (src === 'related') {
      const seed = seeds[Math.floor(Math.random() * seeds.length)];
      items = await mixTracks(seed.id);
    } else if (src === 'viral') {
      const qs = viralQueries();
      items = shuffle(await searchTracks(qs[Math.floor(Math.random() * qs.length)], 10));
      items.sort((x, y) => (cleanScore(y) > 0) - (cleanScore(x) > 0));
    } else {
      const pool = state.fallbackQueries.length ? state.fallbackQueries : DEFAULT_STATE.fallbackQueries;
      items = shuffle(await searchTracks(pool[Math.floor(Math.random() * pool.length)], 5));
      longOk = true;
    }
    items = items.filter((t) => {
      if (!t.url || BAD_TITLE.test(t.title)) return false;
      if (!longOk && t.duration && (t.duration < 60 || t.duration > 600)) return false;
      if (taken.has(normalizeKey(t))) return false;
      if (!allowPlayed && wasAlreadyPlayed(state, t)) return false;
      return true;
    });
    if (items.length) return items;
  }
  return [];
}

function scoreTrack(item, state, index = 0) {
  let score = 0;
  score += Number(item.votes || 0) * 30;
  score += Math.max(0, 20 - index * 2);
  const dur = Number(item.duration || 0);
  if (dur >= 40 && dur <= 720) score += 8;
  const hIdx = historyIndex(state, item);
  if (hIdx !== -1) score -= 10000 - hIdx;
  return score;
}

function pickBestCandidate(list, state, allowPlayed = false) {
  if (!Array.isArray(list) || !list.length) return { track: null, index: -1 };
  const scored = list
    .map((item, index) => ({
      item,
      index,
      played: wasAlreadyPlayed(state, item),
      score: scoreTrack(item, state, index),
    }))
    .filter((e) => allowPlayed || !e.played)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return { track: null, index: -1 };
  return { track: scored[0].item, index: scored[0].index };
}

function prefetchInBackground(onUpdated) {
  if (bgBusy) return;
  bgBusy = true;

  (async () => {
    try {
      let changed = false;

      // 1. Stream lagu yang sedang main
      const s1 = loadState();
      if (s1.nowPlaying && !s1.nowPlaying.streamUrl && s1.nowPlaying.url) {
        const sUrl = await resolveAudioStreamUrl(s1.nowPlaying.url);
        if (sUrl) {
          const fresh = loadState();
          if (fresh.nowPlaying && fresh.nowPlaying.url === s1.nowPlaying.url) {
            fresh.nowPlaying.streamUrl = sUrl;
            saveState(fresh);
            changed = true;
          }
        }
      }

      // 2. Auto-DJ isi antrean
      const current = loadState();
      if (current.autoDJ && current.queue.filter(isAuto).length < 3) {
        const freshHits = (await discoverTracks(current)).slice(0, 4);
        if (freshHits.length) {
          const updated = loadState();
          let added = false;
          for (const h of freshHits) {
            if (!updated.queue.some((x) => normalizeKey(x) === normalizeKey(h))) {
              updated.queue.push({
                ...h,
                requestedBy: 'Auto-DJ',
                votes: 0,
                createdAt: new Date().toISOString(),
              });
              added = true;
            }
          }
          if (added) {
            saveState(updated);
            changed = true;
          }
        }
      }

      // 3. Prefetch stream lagu berikutnya biar pindah lagu instan
      const s3 = loadState();
      const next = orderedQueue(s3)[0];
      if (next && next.url) await resolveAudioStreamUrl(next.url);

      if (changed && typeof onUpdated === 'function') onUpdated();
    } catch (e) {
      console.error('[prefetch]', e.message);
    } finally {
      bgBusy = false;
    }
  })();
}

async function addRequest({ title, url, requestedBy }) {
  const rawInput = String(title || '').trim();
  const urlMatch = String(url || rawInput).match(/https?:\/\/\S+/i);
  let cleanUrl = urlMatch ? urlMatch[0] : '';
  let cleanTitle = rawInput.replace(cleanUrl, '').replace(/\|/g, ' ').trim();
  let duration = 0;
  let id = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  // Search dulu (lama), baru load state, supaya tidak menimpa perubahan lain
  if (!cleanUrl && cleanTitle) {
    const hits = await searchTracks(cleanTitle, 6);
    const best = hits
      .map((h, i) => ({ h, sc: cleanScore(h, i, cleanTitle) }))
      .sort((a, b) => b.sc - a.sc)[0];
    if (best) {
      const h = best.h;
      id = h.id || id;
      cleanUrl = h.url || '';
      cleanTitle = h.title || cleanTitle;
      duration = Number(h.duration || 0);
    }
  }
  if (!cleanUrl) throw new Error('Lagu tidak ditemukan');

  const state = loadState();
  const who = String(requestedBy || 'Guest').trim() || 'Guest';
  if (!['guest', 'aku'].includes(who.toLowerCase())) {
    const mine = state.queue.filter((x) => !isAuto(x) && String(x.requestedBy).toLowerCase() === who.toLowerCase()).length;
    if (mine >= 4) throw new Error('Kamu sudah punya 4 lagu di antrean, tunggu giliran dulu ya');
  }
  const key = normalizeKey({ id, url: cleanUrl });
  const dup = state.queue.find((x) => normalizeKey(x) === key);
  if (dup) {
    dup.votes = Number(dup.votes || 0) + 1;
    saveState(state);
    return dup;
  }

  const item = {
    id,
    title: cleanTitle || 'Request Lagu',
    url: cleanUrl,
    duration,
    requestedBy: String(requestedBy || 'Guest').trim() || 'Guest',
    votes: 1,
    createdAt: new Date().toISOString(),
  };
  state.queue.push(item);
  saveState(state);
  resolveAudioStreamUrl(cleanUrl).catch(() => {});
  prefetchInBackground();
  return item;
}

function voteById(id) {
  const state = loadState();
  const target = state.queue.find((x) => x.id === id);
  if (!target) return null;
  target.votes = Number(target.votes || 0) + 1;
  saveState(state);
  return target;
}

function removeFromQueue(id) {
  const state = loadState();
  const before = state.queue.length;
  state.queue = state.queue.filter((x) => x.id !== id);
  saveState(state);
  return state.queue.length !== before;
}

function startTrack(state, chosen, extra = {}) {
  const cached = chosen.url && streamCache.get(chosen.url) ? streamCache.get(chosen.url).streamUrl : '';
  const track = {
    ...chosen,
    streamUrl: cached || '', // jangan pakai streamUrl lama dari disk, bisa kedaluwarsa
    startedAt: new Date().toISOString(),
    ...extra,
  };
  state.nowPlaying = track;
  markPlayed(state, track);
  saveState(state);
  prefetchInBackground();
  return track;
}

async function playManual(id) {
  const state = loadState();
  const idx = state.queue.findIndex((x) => x.id === id);
  if (idx === -1) return null;
  const [chosen] = state.queue.splice(idx, 1);
  if (state.nowPlaying) markPlayed(state, state.nowPlaying);
  return startTrack(state, chosen, { manual: true });
}

async function skipTrack() {
  let state = loadState();
  // Request selalu boleh diputar (walau pernah diputar). Auto-DJ hanya yang belum pernah.
  const pickFromQueue = (st) =>
    orderedQueue(st).find((t) => !isAuto(t) || !wasAlreadyPlayed(st, t)) || null;

  let nextTrack = pickFromQueue(state);

  if (!nextTrack && state.autoDJ) {
    let found = await discoverTracks(state);
    if (!found.length) found = await discoverTracks(state, true); // semua sudah pernah: ulang
    if (found[0]) nextTrack = { ...found[0], requestedBy: 'Auto-DJ', votes: 0 };
    state = loadState(); // reload setelah await
    const late = pickFromQueue(state); // ada request masuk selama mencari? dahulukan
    if (late) nextTrack = late;
  }

  if (state.nowPlaying) markPlayed(state, state.nowPlaying);

  // Auto-DJ mati & hanya sisa Auto-DJ lama
  if (!nextTrack && state.queue.length) nextTrack = orderedQueue(state)[0];

  if (!nextTrack) {
    state.nowPlaying = null;
    saveState(state);
    prefetchInBackground();
    return null;
  }
  state.queue = state.queue.filter((x) => x.id !== nextTrack.id);
  return startTrack(state, nextTrack);
}

function toggleAutoDJ() {
  const state = loadState();
  state.autoDJ = !state.autoDJ;
  saveState(state);
  return state.autoDJ;
}

function clearHistory() {
  const state = loadState();
  state.playedHistory = [];
  saveState(state);
  return true;
}

function getSummary() {
  const state = loadState();
  const sortedQueue = orderedQueue(state).map((t) => ({ ...t, auto: isAuto(t) }));
  return {
    nowPlaying: state.nowPlaying || null,
    queue: sortedQueue,
    queueCount: sortedQueue.length,
    playedCount: (state.playedHistory || []).length,
    autoDJ: Boolean(state.autoDJ),
    updatedAt: new Date().toISOString(),
  };
}

module.exports = {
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
  loadState,
};
