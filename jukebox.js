const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const DATA_FILE = path.join(__dirname, 'queue.json');

const DEFAULT_STATE = {
  nowPlaying: null,
  pending: [],
  approvedQueue: [],
  rejected: [],
  autoDJ: true,
  fallbackQueries: [
    'lofi hip hop radio beats to relax study to',
    'acoustic chill guitar instrumental mix',
    'indie pop relax playlist',
  ],
};

function loadState() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      fs.writeFileSync(DATA_FILE, JSON.stringify(DEFAULT_STATE, null, 2), 'utf8');
      return JSON.parse(JSON.stringify(DEFAULT_STATE));
    }
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return {
      nowPlaying: raw.nowPlaying || null,
      pending: Array.isArray(raw.pending) ? raw.pending : [],
      approvedQueue: Array.isArray(raw.approvedQueue) ? raw.approvedQueue : [],
      rejected: Array.isArray(raw.rejected) ? raw.rejected : [],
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
  fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2), 'utf8');
}

function runCmd(bin, args, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 * 8 }, (err, stdout, stderr) => {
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
  const bins = process.platform === 'win32' ? ['yt-dlp.exe', 'yt-dlp'] : ['yt-dlp'];
  const args = ['-f', 'bestaudio[ext=m4a]/bestaudio/best', '-g', '--no-playlist', url];

  for (const bin of bins) {
    try {
      const out = await runCmd(bin, args, 25000);
      const firstLine = out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => /^https?:\/\//i.test(s));
      if (firstLine) return firstLine;
    } catch {
      // coba kandidat bin berikutnya
    }
  }
  return '';
}

async function searchTracks(query) {
  const q = String(query || '').trim();
  if (!q) return [];
  const bins = process.platform === 'win32' ? ['yt-dlp.exe', 'yt-dlp'] : ['yt-dlp'];
  const args = ['ytsearch5:' + q, '--dump-single-json', '--flat-playlist', '--no-warnings'];

  for (const bin of bins) {
    try {
      const out = await runCmd(bin, args, 25000);
      const parsed = JSON.parse(out);
      const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
      return entries.map((item, idx) => ({
        id: item.id || `${Date.now()}_${idx}`,
        title: item.title || 'Untitled Track',
        url: item.webpage_url || item.url || (item.id ? `https://www.youtube.com/watch?v=${item.id}` : ''),
        duration: Number(item.duration || 0),
      }));
    } catch {
      // lanjut
    }
  }
  return [];
}

async function attachStreamUrl(track) {
  if (!track || typeof track !== 'object') return null;
  const existing = typeof track.streamUrl === 'string' ? track.streamUrl.trim() : '';
  if (/^https?:\/\//i.test(existing)) {
    return { ...track, streamUrl: existing };
  }
  const targetUrl = track.url || (track.id ? `https://www.youtube.com/watch?v=${track.id}` : '');
  const resolved = await resolveAudioStreamUrl(targetUrl);
  return {
    ...track,
    url: targetUrl,
    streamUrl: resolved || '',
  };
}

function addPendingRequest({ title, url, requestedBy }) {
  const state = loadState();
  const cleanTitle = String(title || '').trim() || 'Request Lagu';
  const cleanUrl = String(url || '').trim();
  const item = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title: cleanTitle,
    url: cleanUrl,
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
  state.pending.sort((a, b) => Number(b.votes || 0) - Number(a.votes || 0));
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

async function skipCurrentTrack() {
  const state = loadState();
  let nextTrack = null;

  if (state.approvedQueue.length > 0) {
    nextTrack = state.approvedQueue.shift();
  } else if (state.pending.length > 0) {
    state.pending.sort((a, b) => Number(b.votes || 0) - Number(a.votes || 0));
    nextTrack = state.pending.shift();
  } else if (state.autoDJ) {
    const pool = state.fallbackQueries.length ? state.fallbackQueries : DEFAULT_STATE.fallbackQueries;
    const pickedQuery = pool[Math.floor(Math.random() * pool.length)];
    const found = await searchTracks(pickedQuery);
    if (found.length > 0) {
      nextTrack = found[Math.floor(Math.random() * found.length)];
    }
  }

  if (!nextTrack) {
    state.nowPlaying = null;
    saveState(state);
    return null;
  }

  const resolvedTrack = await attachStreamUrl({
    ...nextTrack,
    startedAt: new Date().toISOString(),
  });

  state.nowPlaying = resolvedTrack;
  saveState(state);
  return resolvedTrack;
}

function getSummary() {
  const state = loadState();
  return {
    nowPlaying: state.nowPlaying || null,
    pendingCount: state.pending.length,
    approvedQueueCount: state.approvedQueue.length,
    rejectedCount: state.rejected.length,
    autoDJ: Boolean(state.autoDJ),
    fallbackCount: state.fallbackQueries.length,
    pending: state.pending,
    approvedQueue: state.approvedQueue,
    rejected: state.rejected,
    updatedAt: new Date().toISOString(),
  };
}

module.exports = {
  searchTracks,
  resolveAudioStreamUrl,
  attachStreamUrl,
  addPendingRequest,
  voteRequest,
  deletePendingRequest,
  deleteApprovedItem,
  skipCurrentTrack,
  toggleAutoDJ,
  addFallbackQuery,
  getSummary,
  loadState,
};
