const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const DATA_FILE = path.join(__dirname, 'queue.json');

const DEFAULT_STATE = {
  nowPlaying: null,
  pending: [],
  approvedQueue: [],
  rejected: [],
  playedHistory: [],
  autoDJ: true,
  fallbackQueries: [
    'lofi hip hop radio beats to relax study to',
    'acoustic chill guitar instrumental mix',
    'city pop chill instrumental',
    'indie pop relax playlist',
  ],
};

const streamCache = new Map();
const searchCache = new Map();
let prefetchBusy = false;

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
    return {
      nowPlaying: raw.nowPlaying || null,
      pending: Array.isArray(raw.pending) ? raw.pending : [],
      approvedQueue: Array.isArray(raw.approvedQueue) ? raw.approvedQueue : [],
      rejected: Array.isArray(raw.rejected) ? raw.rejected : [],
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

function historyIndex(state, track) {
  const key = normalizeKey(track);
  if (!key) return -1;
  const hist = Array.isArray(state.playedHistory) ? state.playedHistory : [];
  return hist.findIndex((h) => h.key === key);
}

function wasAlreadyPlayed(state, track) {
  return historyIndex(state, track) !== -1;
}

function runCmd(bin, args, timeoutMs = 4500) {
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
  if (cached && Date.now() - cached.ts < 1000 * 60 * 15) {
    return cached.streamUrl;
  }

  const bins = process.platform === 'win32' ? ['yt-dlp.exe', 'yt-dlp'] : ['yt-dlp'];
  const args = ['-f', 'bestaudio[ext=m4a]/bestaudio/best', '-g', '--no-playlist', '--no-warnings', url];

  for (const bin of bins) {
    try {
      const out = await runCmd(bin, args, 4500);
      const firstLine = out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => /^https?:\/\//i.test(s));
      if (firstLine) {
        streamCache.set(url, { streamUrl: firstLine, ts: Date.now() });
        return firstLine;
      }
    } catch {}
  }
  return '';
}

async function searchTracks(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const cached = searchCache.get(q);
  if (cached && Date.now() - cached.ts < 1000 * 60 * 15) {
    return cached.items;
  }

  const bins = process.platform === 'win32' ? ['yt-dlp.exe', 'yt-dlp'] : ['yt-dlp'];
  const args = ['ytsearch6:' + q, '--dump-single-json', '--flat-playlist', '--no-warnings'];

  for (const bin of bins) {
    try {
      const out = await runCmd(bin, args, 4500);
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
        searchCache.set(q, { items, ts: Date.now() });
        return items;
      }
    } catch {}
  }
  return [];
}

function scoreCandidate(item, state, index = 0) {
  let score = 0;
  score += Number(item.votes || 0) * 25;
  score += Math.max(0, 15 - index * 2);
  const dur = Number(item.duration || 0);
  if (dur >= 45 && dur <= 600) score += 8;

  const hIdx = historyIndex(state, item);
  if (hIdx !== -1) {
    // Jika terpaksa memakai riwayat lama (semua sudah terputar), pilih yang paling lama diputar
    score -= 10000 - hIdx;
  }
  return score;
}

function pickBestFromList(list, state, allowPlayed = false) {
  if (!Array.isArray(list) || !list.length) return { track: null, index: -1 };
  const ranked = list
    .map((item, index) => ({
      item,
      index,
      played: wasAlreadyPlayed(state, item),
      score: scoreCandidate(item, state, index),
    }))
    .filter((entry) => allowPlayed || !entry.played)
    .sort((a, b) => b.score - a.score);

  if (!ranked.length) return { track: null, index: -1 };
  return { track: ranked[0].item, index: ranked[0].index };
}

function prefetchInBackground(onDone) {
  if (prefetchBusy) return;
  prefetchBusy = true;

  (async () => {
    try {
      const state = loadState();
      if (state.nowPlaying && !state.nowPlaying.streamUrl && state.nowPlaying.url) {
        const sUrl = await resolveAudioStreamUrl(state.nowPlaying.url);
        if (sUrl) {
          const fresh = loadState();
          if (fresh.nowPlaying && fresh.nowPlaying.url === state.nowPlaying.url) {
            fresh.nowPlaying.streamUrl = sUrl;
            saveState(fresh);
            if (typeof onDone === 'function') onDone();
          }
        }
      }

      const latest = loadState();
      if (latest.autoDJ && latest.approvedQueue.length < 2) {
        const pool = latest.fallbackQueries.length ? latest.fallbackQueries : DEFAULT_STATE.fallbackQueries;
        const q = pool[Math.floor(Math.random() * pool.length)];
        const hits = await searchTracks(q);
        const freshCandidates = hits.filter((h) => !wasAlreadyPlayed(latest, h)).slice(0, 3);
        if (freshCandidates.length > 0) {
          const updated = loadState();
          for (const c of freshCandidates) {
            if (!updated.approvedQueue.some((x) => normalizeKey(x) === normalizeKey(c))) {
              updated.approvedQueue.push(c);
            }
          }
          saveState(updated);
          if (typeof onDone === 'function') onDone();
        }
      }
    } catch {}
    finally {
      prefetchBusy = false;
    }
  })();
}

function addPendingRequest({ id, title, url, duration, requestedBy }) {
  const state = loadState();
  const cleanTitle = String(title || '').trim() || 'Request Lagu';
  const cleanUrl = String(url || '').trim();
  const item = {
    id: id || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title: cleanTitle,
    url: cleanUrl,
    duration: Number(duration || 0),
    requestedBy: String(requestedBy || 'Guest').trim() || 'Guest',
    votes: 1,
    createdAt: new Date().toISOString(),
  };
  state.pending.push(item);
  saveState(state);
  return item;
}

function voteRequest(id) {
  const state = loadState();
  const found = state.pending.find((x) => x.id === id);
  if (!found) return null;
  found.votes = Number(found.votes || 0) + 1;
  state.pending.sort((a, b) => scoreCandidate(b, state) - scoreCandidate(a, state));
  saveState(state);
  return found;
}

function deletePendingRequest(id) {
  const state = loadState();
  state.pending = state.pending.filter((x) => x.id !== id);
  saveState(state);
  return true;
}

function deleteApprovedItem(id) {
  const state = loadState();
  state.approvedQueue = state.approvedQueue.filter((x) => x.id !== id);
  saveState(state);
  return true;
}

function toggleAutoDJ() {
  const state = loadState();
  state.autoDJ = !state.autoDJ;
  saveState(state);
  return state.autoDJ;
}

function addFallbackQuery(query) {
  const state = loadState();
  const q = String(query || '').trim();
  if (!q) return state.fallbackQueries;
  if (!state.fallbackQueries.includes(q)) {
    state.fallbackQueries.push(q);
    saveState(state);
  }
  return state.fallbackQueries;
}

async function playManualTrackById(id) {
  const state = loadState();
  let chosen = null;

  const appIdx = state.approvedQueue.findIndex((x) => x.id === id);
  if (appIdx !== -1) {
    chosen = state.approvedQueue.splice(appIdx, 1)[0];
  } else {
    const penIdx = state.pending.findIndex((x) => x.id === id);
    if (penIdx !== -1) {
      chosen = state.pending.splice(penIdx, 1)[0];
    }
  }

  if (!chosen) return null;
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

async function skipCurrentTrack() {
  const state = loadState();
  if (state.nowPlaying) {
    markPlayed(state, state.nowPlaying);
  }

  let nextTrack = null;

  // 1. Prioritas approvedQueue (belum pernah diputar)
  const appPick = pickBestFromList(state.approvedQueue, state, false);
  if (appPick.track) {
    nextTrack = state.approvedQueue.splice(appPick.index, 1)[0];
  }

  // 2. Prioritas pending (belum pernah diputar)
  if (!nextTrack) {
    const penPick = pickBestFromList(state.pending, state, false);
    if (penPick.track) {
      nextTrack = state.pending.splice(penPick.index, 1)[0];
    }
  }

  // 3. Cek searchCache (belum pernah diputar)
  if (!nextTrack && state.autoDJ) {
    for (const entry of searchCache.values()) {
      const freshPick = pickBestFromList(entry.items || [], state, false);
      if (freshPick.track) {
        nextTrack = freshPick.track;
        break;
      }
    }
  }

  // 4. Jika antrean & cache belum punya lagu baru, cari langsung dari query fallback
  if (!nextTrack && state.autoDJ) {
    const pool = state.fallbackQueries.length ? state.fallbackQueries : DEFAULT_STATE.fallbackQueries;
    const q = pool[Math.floor(Math.random() * pool.length)];
    const hits = await searchTracks(q);
    const freshHit = pickBestFromList(hits, state, false);
    if (freshHit.track) {
      nextTrack = freshHit.track;
    } else if (hits.length > 0) {
      // Fallback terakhir bila semua sudah pernah terputar agar tidak pernah berhenti kosong
      const oldestHit = pickBestFromList(hits, state, true);
      nextTrack = oldestHit.track;
    }
  }

  // 5. Fallback terakhir dari approvedQueue/pending yang sudah pernah diputar jika autoDJ mati/kosong
  if (!nextTrack) {
    const anyApp = pickBestFromList(state.approvedQueue, state, true);
    if (anyApp.track) nextTrack = state.approvedQueue.splice(anyApp.index, 1)[0];
  }
  if (!nextTrack) {
    const anyPen = pickBestFromList(state.pending, state, true);
    if (anyPen.track) nextTrack = state.pending.splice(anyPen.index, 1)[0];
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

function getSummary() {
  const state = loadState();
  const sortedPending = state.pending
    .slice()
    .sort((a, b) => scoreCandidate(b, state) - scoreCandidate(a, state));

  return {
    nowPlaying: state.nowPlaying || null,
    pendingCount: sortedPending.length,
    approvedQueueCount: state.approvedQueue.length,
    rejectedCount: state.rejected.length,
    playedCount: (state.playedHistory || []).length,
    autoDJ: Boolean(state.autoDJ),
    fallbackCount: state.fallbackQueries.length,
    pending: sortedPending,
    approvedQueue: state.approvedQueue,
    rejected: state.rejected,
    updatedAt: new Date().toISOString(),
  };
}

module.exports = {
  searchTracks,
  resolveAudioStreamUrl,
  prefetchInBackground,
  addPendingRequest,
  voteRequest,
  deletePendingRequest,
  deleteApprovedItem,
  playManualTrackById,
  skipCurrentTrack,
  toggleAutoDJ,
  addFallbackQuery,
  getSummary,
  loadState,
};
