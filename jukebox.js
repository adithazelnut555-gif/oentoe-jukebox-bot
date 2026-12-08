const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const DATA_FILE = path.join(__dirname, 'queue.json');

const DEFAULT_FALLBACK_QUERIES = [
  'lofi hip hop radio beats to relax study',
  'happy asmara rungkad official music video',
  'raim laode komang official audio',
  'for revenge jakarta hari ini',
];

function loadState() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      return {
        pending: [],
        approvedQueue: [],
        nowPlaying: null,
        history: [],
        rejected: [],
        autoDJ: true,
        fallbackQueries: [...DEFAULT_FALLBACK_QUERIES],
        fallbackIndex: 0,
      };
    }
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return {
      pending: Array.isArray(raw.pending) ? raw.pending : [],
      approvedQueue: Array.isArray(raw.approvedQueue) ? raw.approvedQueue : [],
      nowPlaying: raw.nowPlaying || null,
      history: Array.isArray(raw.history) ? raw.history : [],
      rejected: Array.isArray(raw.rejected) ? raw.rejected : [],
      autoDJ: typeof raw.autoDJ === 'boolean' ? raw.autoDJ : true,
      fallbackQueries:
        Array.isArray(raw.fallbackQueries) && raw.fallbackQueries.length
          ? raw.fallbackQueries
          : [...DEFAULT_FALLBACK_QUERIES],
      fallbackIndex: typeof raw.fallbackIndex === 'number' ? raw.fallbackIndex : 0,
    };
  } catch {
    return {
      pending: [],
      approvedQueue: [],
      nowPlaying: null,
      history: [],
      rejected: [],
      autoDJ: true,
      fallbackQueries: [...DEFAULT_FALLBACK_QUERIES],
      fallbackIndex: 0,
    };
  }
}

function saveState(state) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
}

function runYtDlp(args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    execFile(
      'yt-dlp',
      args,
      { maxBuffer: 15 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr || err.message));
          return;
        }
        resolve(stdout.trim());
      }
    );
  });
}

function isUrl(input) {
  try {
    const u = new URL(input.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

async function searchTracks(queryOrUrl, limit = 3) {
  const clean = queryOrUrl.trim();
  if (!clean) throw new Error('Query atau link lagu kosong.');

  const target = isUrl(clean) ? clean : `ytsearch${limit}:${clean}`;
  const raw = await runYtDlp([
    '--dump-single-json',
    '--flat-playlist',
    '--no-warnings',
    target,
  ]);

  const data = JSON.parse(raw);
  const entries = Array.isArray(data.entries) && data.entries.length > 0 ? data.entries : [data];

  return entries.slice(0, limit).map((item, idx) => ({
    id: item.id || `track-${Date.now()}-${idx}`,
    title: item.title || clean,
    artist: item.uploader || item.channel || 'YouTube',
    durationSec: typeof item.duration === 'number' ? item.duration : null,
    url: item.webpage_url || item.url || (item.id ? `https://www.youtube.com/watch?v=${item.id}` : clean),
  }));
}

async function resolveAudioStreamUrl(trackUrl) {
  return runYtDlp([
    '-f', 'bestaudio[ext=m4a]/bestaudio/best',
    '--get-url',
    '--no-warnings',
    trackUrl,
  ]);
}

function renumberQueue(state) {
  state.pending.forEach((item, index) => {
    item.number = index + 1;
  });
}

function addPendingRequest(queryOrUrl, requesterName = 'Tamu', requesterId = 'guest', chatJid = null) {
  const state = loadState();
  const item = {
    number: state.pending.length + 1,
    requestId: `req-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    query: queryOrUrl,
    requesterName,
    requesterId,
    chatJid,
    voters: [requesterId],
    createdAt: new Date().toISOString(),
  };
  state.pending.push(item);
  renumberQueue(state);
  saveState(state);
  return item;
}

function voteRequest(number, voterId = 'guest') {
  const state = loadState();
  const idx = state.pending.findIndex((item) => item.number === Number(number));
  if (idx === -1) return null;

  const target = state.pending[idx];
  if (!target.voters.includes(voterId)) {
    target.voters.push(voterId);
  }

  const voteCount = target.voters.length;
  if (voteCount >= 2 && idx > 0) {
    const stepsUp = voteCount - 1;
    const nextIdx = Math.max(0, idx - stepsUp);
    state.pending.splice(idx, 1);
    state.pending.splice(nextIdx, 0, target);
  }

  renumberQueue(state);
  saveState(state);
  return target;
}

function deletePendingRequest(number) {
  const state = loadState();
  const idx = state.pending.findIndex((item) => item.number === Number(number));
  if (idx === -1) return null;

  const [removed] = state.pending.splice(idx, 1);
  renumberQueue(state);
  saveState(state);
  return removed;
}

function deleteApprovedItem(indexOneBased) {
  const state = loadState();
  const idx = Number(indexOneBased) - 1;
  if (idx < 0 || idx >= state.approvedQueue.length) return null;

  const [removed] = state.approvedQueue.splice(idx, 1);
  saveState(state);
  return removed;
}

async function prepareTrackForPlay(rawTrack, meta = {}) {
  let streamUrl = null;
  try {
    streamUrl = await resolveAudioStreamUrl(rawTrack.url);
  } catch {
    streamUrl = null;
  }

  return {
    ...rawTrack,
    ...meta,
    streamUrl,
    startedAt: new Date().toISOString(),
    approvedAt: new Date().toISOString(),
  };
}

async function buildAutoDJTrack(state, chatJid = null) {
  const queries = state.fallbackQueries;
  const query = queries[state.fallbackIndex % queries.length];
  state.fallbackIndex = (state.fallbackIndex + 1) % queries.length;

  const matches = await searchTracks(query, 1);
  const picked = matches[0] || {
    id: `autodj-${Date.now()}`,
    title: query,
    artist: 'Auto-DJ',
    durationSec: 180,
    url: query,
  };

  return prepareTrackForPlay(picked, {
    requestedBy: 'Auto-DJ',
    requestedByJid: chatJid,
    votes: 0,
    approvedBy: 'Auto-DJ',
    isAutoDJ: true,
  });
}

async function approveRequest(number, approvedBy = 'Host', chatJid = null) {
  const state = loadState();
  const idx = state.pending.findIndex((item) => item.number === Number(number));
  if (idx === -1) return null;

  const [reqItem] = state.pending.splice(idx, 1);
  renumberPending(state);

  const matches = await searchTracks(reqItem.query, 1);
  const picked = matches[0] || {
    id: reqItem.requestId,
    title: reqItem.query,
    artist: 'Unknown',
    durationSec: 180,
    url: reqItem.query,
  };

  const queuedTrack = await prepareTrackForPlay(picked, {
    requestedBy: reqItem.requesterName,
    requestedByJid: chatJid || reqItem.chatJid || null,
    votes: reqItem.voters.length,
    approvedBy,
    isAutoDJ: false,
  });

  if (!state.nowPlaying || state.nowPlaying.isAutoDJ) {
    state.nowPlaying = queuedTrack;
  } else {
    state.approvedQueue.push(queuedTrack);
  }

  saveState(state);
  return queuedTrack;
}

async function skipCurrentTrack(chatJid = null) {
  const state = loadState();
  const targetChat = chatJid || state.nowPlaying?.requestedByJid || null;

  if (state.nowPlaying && !state.nowPlaying.isAutoDJ) {
    state.history.unshift({ ...state.nowPlaying, skippedAt: new Date().toISOString() });
    state.history = state.history.slice(0, 25);
  }

  if (state.approvedQueue.length > 0) {
    const next = state.approvedQueue.shift();
    state.nowPlaying = {
      ...next,
      startedAt: new Date().toISOString(),
    };
  } else if (state.pending.length > 0) {
    const reqItem = state.pending.shift();
    renumberQueue(state);
    const matches = await searchTracks(reqItem.query, 1);
    const picked = matches[0] || {
      id: reqItem.requestId,
      title: reqItem.query,
      artist: 'Unknown',
      durationSec: 180,
      url: reqItem.query,
    };
    state.nowPlaying = await prepareTrackForPlay(picked, {
      requestedBy: reqItem.requesterName,
      requestedByJid: targetChat || reqItem.chatJid || null,
      votes: reqItem.voters.length,
      approvedBy: 'Queue',
      isAutoDJ: false,
    });
  } else if (state.autoDJ) {
    state.nowPlaying = await buildAutoDJTrack(state, targetChat);
  } else {
    state.nowPlaying = null;
  }

  saveState(state);
  return state.nowPlaying;
}

function toggleAutoDJ(forceValue = null) {
  const state = loadState();
  state.autoDJ = typeof forceValue === 'boolean' ? forceValue : !state.autoDJ;
  saveState(state);
  return state.autoDJ;
}

function addFallbackQuery(query) {
  const clean = (query || '').trim();
  if (!clean) return null;
  const state = loadState();
  state.fallbackQueries.push(clean);
  saveState(state);
  return clean;
}

function getSummary() {
  const state = loadState();
  return {
    nowPlaying: state.nowPlaying,
    pendingCount: state.pending.length,
    approvedQueueCount: state.approvedQueue.length,
    rejectedCount: state.rejected.length,
    autoDJ: state.autoDJ,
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
  addPendingRequest,
  voteRequest,
  deletePendingRequest,
  deleteApprovedItem,
  rejectRequest,
  approveRequest,
  skipCurrentTrack,
  toggleAutoDJ,
  addFallbackQuery,
  getSummary,
  loadState,
};
