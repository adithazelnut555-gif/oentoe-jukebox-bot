const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const DATA_FILE = path.join(__dirname, 'queue.json');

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

function loadState() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      const init = JSON.parse(JSON.stringify(DEFAULT_STATE));
      fs.writeFileSync(DATA_FILE, JSON.stringify(init, null, 2), 'utf8');
      return init;
    }
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const mergedQueue = [
      ...(Array.isArray(raw.queue) ? raw.queue : []),
      ...(Array.isArray(raw.approvedQueue) ? raw.approvedQueue : []),
      ...(Array.isArray(raw.pending) ? raw.pending : []),
    ];

    const seen = new Set();
    const dedupedQueue = mergedQueue.filter((item) => {
      const k = normalizeKey(item) || String(item.id || Math.random());
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });

    return {
      nowPlaying: raw.nowPlaying || null,
      queue: dedupedQueue,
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

function saveState(state) {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch {}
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
  state.playedHistory = Array.isArray(state.playedHistory) ? state.playedHistory : [];
  state.playedHistory = state.playedHistory.filter((h) => h.key !== key);
  state.playedHistory.push({
    key,
    title: track.title || 'Untitled',
    url: track.url || '',
    playedAt: new Date().toISOString(),
  });
  if (state.playedHistory.length > 500) {
    state.playedHistory = state.playedHistory.slice(-500);
  }
}

function runCmd(bin, args, timeoutMs = 3500) {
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

async function resolveAudioStreamUrl(url) {
  if (!url || !/^https?:\/\//i.test(url)) return '';
  const cached = streamCache.get(url);
  if (cached && Date.now() - cached.ts < 1000 * 60 * 20) {
    return cached.streamUrl;
  }

  const bins = process.platform === 'win32' ? ['yt-dlp.exe', 'yt-dlp'] : ['yt-dlp'];
  const args = ['-f', 'bestaudio[ext=m4a]/bestaudio/best', '-g', '--no-playlist', '--no-warnings', url];

  for (const bin of bins) {
    try {
      const out = await runCmd(bin, args, 3500);
      const line = out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => /^https?:\/\//i.test(s));
      if (line) {
        streamCache.set(url, { streamUrl: line, ts: Date.now() });
        return line;
      }
    } catch {}
  }
  return '';
}

async function searchTracks(query) {
  const q = String(query || '').trim();
  if (!q) return [];
  const key = q.toLowerCase();
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.ts < 1000 * 60 * 15) {
    return cached.items;
  }

  const bins = process.platform === 'win32' ? ['yt-dlp.exe', 'yt-dlp'] : ['yt-dlp'];
  const args = ['ytsearch5:' + q, '--dump-single-json', '--flat-playlist', '--no-warnings'];

  for (const bin of bins) {
    try {
      const out = await runCmd(bin, args, 3500);
      const parsed = JSON.parse(out);
      const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
      const items = entries.map((item, idx) => ({
        id: item.id || `${Date.now()}_${idx}`,
        title: item.title || 'Untitled Track',
        url: item.webpage_url || item.url || (item.id ? `https://www.youtube.com/watch?v=${item.id}` : ''),
        duration: Number(item.duration || 0),
        query: q,
      }));
      if (items.length) {
        searchCache.set(key, { items, ts: Date.now() });
        return items;
      }
    } catch {}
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
  if (hIdx !== -1) {
    // Penalti besar agar tidak terputar ulang otomatis; jika terpaksa, pilih yang paling lama
    score -= 10000 - hIdx;
  }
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
    .filter((entry) => allowPlayed || !entry.played)
    .sort((a, b) => b.score - a.score);

  if (!scored.length) return { track: null, index: -1 };
  return { track: scored[0].item, index: scored[0].index };
}

function prefetchInBackground(onUpdated) {
  if (bgBusy) return;
  bgBusy = true;

  (async () => {
    try {
      const state = loadState();
      let changed = false;

      if (state.nowPlaying && !state.nowPlaying.streamUrl && state.nowPlaying.url) {
        const sUrl = await resolveAudioStreamUrl(state.nowPlaying.url);
        if (sUrl) {
          const fresh = loadState();
          if (fresh.nowPlaying && fresh.nowPlaying.url === state.nowPlaying.url) {
            fresh.nowPlaying.streamUrl = sUrl;
            saveState(fresh);
            changed = true;
          }
        }
      }

      const current = loadState();
      if (current.autoDJ && current.queue.length < 2) {
        const pool = current.fallbackQueries.length ? current.fallbackQueries : DEFAULT_STATE.fallbackQueries;
        const q = pool[Math.floor(Math.random() * pool.length)];
        const hits = await searchTracks(q);
        const freshHits = hits.filter((h) => !wasAlreadyPlayed(current, h)).slice(0, 3);
        if (freshHits.length) {
          const updated = loadState();
          for (const h of freshHits) {
            if (!updated.queue.some((x) => normalizeKey(x) === normalizeKey(h))) {
              updated.queue.push({
                ...h,
                requestedBy: 'Auto-DJ',
                votes: 1,
                createdAt: new Date().toISOString(),
              });
              changed = true;
            }
          }
          if (changed) saveState(updated);
        }
      }

      if (changed && typeof onUpdated === 'function') {
        onUpdated();
      }
    } catch {}
    finally {
      bgBusy = false;
    }
  })();
}

async function addRequest({ title, url, requestedBy }) {
  const state = loadState();
  const rawInput = String(title || '').trim();
  const urlMatch = String(url || rawInput).match(/https?:\/\/\S+/i);
  let cleanUrl = urlMatch ? urlMatch[0] : '';
  let cleanTitle = rawInput.replace(cleanUrl, '').replace(/\|/g, ' ').trim();
  let duration = 0;
  let id = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  if (!cleanUrl && cleanTitle) {
    const hits = await searchTracks(cleanTitle);
    if (hits[0]) {
      id = hits[0].id || id;
      cleanUrl = hits[0].url || '';
      cleanTitle = hits[0].title || cleanTitle;
      duration = Number(hits[0].duration || 0);
    }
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
  prefetchInBackground();
  return item;
}

function voteById(id) {
  const state = loadState();
  const target = state.queue.find((x) => x.id === id);
  if (!target) return null;
  target.votes = Number(target.votes || 0) + 1;
  state.queue.sort((a, b) => scoreTrack(b, state) - scoreTrack(a, state));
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

async function playManual(id) {
  const state = loadState();
  const idx = state.queue.findIndex((x) => x.id === id);
  if (idx === -1) return null;

  const [chosen] = state.queue.splice(idx, 1);
  if (state.nowPlaying) markPlayed(state, state.nowPlaying);

  const cachedStream = chosen.url && streamCache.get(chosen.url) ? streamCache.get(chosen.url).streamUrl : '';
  const track = {
    ...chosen,
    streamUrl: chosen.streamUrl || cachedStream || '',
    manual: true,
    startedAt: new Date().toISOString(),
  };

  state.nowPlaying = track;
  markPlayed(state, track);
  saveState(state);
  prefetchInBackground();
  return track;
}

async function skipTrack() {
  const state = loadState();
  if (state.nowPlaying) {
    markPlayed(state, state.nowPlaying);
  }

  let nextTrack = null;

  // 1. Pilih kandidat terbaik di antrean yang belum pernah diputar
  const freshPick = pickBestCandidate(state.queue, state, false);
  if (freshPick.track) {
    [nextTrack] = state.queue.splice(freshPick.index, 1);
  }

  // 2. Cek cache pencarian jika antrean belum punya lagu baru
  if (!nextTrack && state.autoDJ) {
    for (const entry of searchCache.values()) {
      const cachedPick = pickBestCandidate(entry.items || [], state, false);
      if (cachedPick.track) {
        nextTrack = cachedPick.track;
        break;
      }
    }
  }

  // 3. Jika antrean & cache kosong, ambil query fallback secara cepat
  if (!nextTrack && state.autoDJ) {
    const pool = state.fallbackQueries.length ? state.fallbackQueries : DEFAULT_STATE.fallbackQueries;
    const q = pool[Math.floor(Math.random() * pool.length)];
    const hits = await searchTracks(q);
    const freshHit = pickBestCandidate(hits, state, false);
    nextTrack = freshHit.track || (hits.length ? pickBestCandidate(hits, state, true).track : null);
  }

  // 4. Fallback terakhir dari antrean lama bila semua sudah pernah diputar
  if (!nextTrack && state.queue.length > 0) {
    const anyPick = pickBestCandidate(state.queue, state, true);
    if (anyPick.track) {
      [nextTrack] = state.queue.splice(anyPick.index, 1);
    }
  }

  if (!nextTrack) {
    state.nowPlaying = null;
    saveState(state);
    prefetchInBackground();
    return null;
  }

  const cachedStream = nextTrack.url && streamCache.get(nextTrack.url) ? streamCache.get(nextTrack.url).streamUrl : '';
  const track = {
    ...nextTrack,
    streamUrl: nextTrack.streamUrl || cachedStream || '',
    startedAt: new Date().toISOString(),
  };

  state.nowPlaying = track;
  markPlayed(state, track);
  saveState(state);
  prefetchInBackground();
  return track;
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
  const sortedQueue = state.queue
    .slice()
    .sort((a, b) => scoreTrack(b, state) - scoreTrack(a, state));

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
  searchTracks,
  prefetchInBackground,
  loadState,
};
