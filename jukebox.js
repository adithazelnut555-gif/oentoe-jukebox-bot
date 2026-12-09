/* SAFE_RESOLVE_STREAM_GUARD */
if (typeof resolveAudioStreamUrl === "undefined") { var resolveAudioStreamUrl = async (u) => u || ""; }
/* SAFE_SEARCHTRACKS_GUARD */
if (typeof searchTracks === "undefined") { var searchTracks = async () => []; }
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
        playedTrackKeys: [],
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
      playedTrackKeys: Array.isArray(raw.playedTrackKeys) ? raw.playedTrackKeys : [],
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
        playedTrackKeys: [],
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
  triggerPrefetch(state.nowPlaying?.requestedByJid || null);
  return target;
}

function deletePendingRequest(number) {
  const state = loadState();
  const idx = state.pending.findIndex((item) => item.number === Number(number));
  if (idx === -1) return null;

  const [removed] = state.pending.splice(idx, 1);
  renumberQueue(state);
  saveState(state);
  triggerPrefetch(state.nowPlaying?.requestedByJid || null);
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

const VIRAL_DISCOVERY_QUERIES = [
  'lagu viral tiktok indonesia terbaru',
  'lagu hits indonesia terpopuler',
  'billboard hot hits pop dance',
  'indie chill alternative music',
  'electronic synthwave upbeat mix',
  'rock alternative classics hits',
  'hip hop rnb party hits',
  'anime opening ending hits',
];

function normalizeTextKey(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\b(official|video|audio|lyrics?|lirik|mv|hd|4k|live|remix|cover|sped\s*up|slowed|reverb|version|ver)\b/gi, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getTrackSignatures(track) {
  if (!track) return [];
  const keys = new Set();
  const idPart = String(track.id || '').trim().toLowerCase();
  const urlPart = String(track.url || '').trim().toLowerCase();
  const normTitle = normalizeTextKey(track.title);
  const normArtist = normalizeTextKey(track.artist);

  if (idPart) keys.add(`id:${idPart}`);
  if (urlPart) keys.add(`url:${urlPart}`);
  if (normTitle) keys.add(`title:${normTitle}`);
  if (normTitle && normArtist) keys.add(`pair:${normTitle}::${normArtist}`);
  return Array.from(keys);
}

function isTrackAlreadySeen(track, seenSet, currentSigs) {
  const sigs = getTrackSignatures(track);
  if (!sigs.length) return false;
  for (const s of sigs) {
    if (currentSigs.has(s) || seenSet.has(s)) {
      return true;
    }
  }
  return false;
}

function recordPlayedTrack(state, track) {
  const sigs = getTrackSignatures(track);
  if (!sigs.length) return;
  if (!Array.isArray(state.playedTrackKeys)) {
    state.playedTrackKeys = [];
  }
  for (const s of sigs) {
    if (!state.playedTrackKeys.includes(s)) {
      state.playedTrackKeys.push(s);
    }
  }
  if (state.playedTrackKeys.length > 400) {
    state.playedTrackKeys = state.playedTrackKeys.slice(-400);
  }
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function buildAutoDJTrack(state, chatJid = null) {
  const lastTrack = state.nowPlaying || state.history[0] || null;
  const currentSigs = new Set(getTrackSignatures(state.nowPlaying));

  if (!Array.isArray(state.playedTrackKeys)) {
    state.playedTrackKeys = [];
  }
  if (lastTrack) {
    recordPlayedTrack(state, lastTrack);
  }

  let seenSet = new Set(state.playedTrackKeys);
  const customFallbacks = Array.isArray(state.fallbackQueries) && state.fallbackQueries.length
    ? state.fallbackQueries
    : DEFAULT_FALLBACK_QUERIES;

  const step = Number(state.fallbackIndex || 0);
  state.fallbackIndex = (step + 1) % 100000;

  const queries = [];
  const lastArtist = String(lastTrack?.artist || '').trim();
  const lastTitleNorm = normalizeTextKey(lastTrack?.title || '');

  // Selang-seling antara nyambung ke lagu terakhir & lagu viral/genre berbeda agar tidak monoton
  if (step % 2 === 0 && lastArtist && lastArtist.toLowerCase() !== 'unknown') {
    const artistVariants = [
      `${lastArtist} lagu terbaik`,
      `${lastArtist} popular songs`,
      lastTitleNorm ? `${lastTitleNorm.split(' ').slice(0, 3).join(' ')} lagu mirip` : `${lastArtist} hits`,
    ];
    queries.push(artistVariants[step % artistVariants.length]);
  }

  const viralA = VIRAL_DISCOVERY_QUERIES[step % VIRAL_DISCOVERY_QUERIES.length];
  const viralB = VIRAL_DISCOVERY_QUERIES[(step + 3) % VIRAL_DISCOVERY_QUERIES.length];
  const customA = customFallbacks[step % customFallbacks.length];

  queries.push(viralA, customA, viralB);
  for (const q of shuffleArray([...VIRAL_DISCOVERY_QUERIES, ...customFallbacks])) {
    if (!queries.includes(q)) queries.push(q);
  }

  let gathered = [];

  for (const q of queries.slice(0, 5)) {
    try {
      const matches = (typeof searchTracks === "function" ? await searchTracks(q, 12) : []);
      if (Array.isArray(matches) && matches.length) {
        gathered = gathered.concat(matches);
        const freshPool = shuffleArray(matches).filter((m) => !isTrackAlreadySeen(m, seenSet, currentSigs));
        if (freshPool.length > 0) {
          const picked = freshPool[0];
          recordPlayedTrack(state, picked);
          return prepareTrackForPlay(picked, {
            requestedBy: 'Auto-DJ',
            requestedByJid: chatJid,
            votes: 0,
            approvedBy: 'Auto-DJ',
            isAutoDJ: true,
          });
        }
      }
    } catch {
      // Lanjut ke query berikutnya
    }
  }

  // Jika semua kandidat di pool sudah pernah diputar, reset riwayat seen (kecuali lagu aktif)
  state.playedTrackKeys = Array.from(currentSigs);
  seenSet = new Set(state.playedTrackKeys);

  const fallbackPool = shuffleArray(gathered).filter((m) => !isTrackAlreadySeen(m, seenSet, currentSigs));
  const finalPicked = fallbackPool[0] || gathered[0] || {
    id: `autodj-${Date.now()}`,
    title: viralA,
    artist: 'Auto-DJ Viral',
    durationSec: 180,
    url: viralA,
  };

  recordPlayedTrack(state, finalPicked);
  return prepareTrackForPlay(finalPicked, {
    requestedBy: 'Auto-DJ',
    requestedByJid: chatJid,
    votes: 0,
    approvedBy: 'Auto-DJ',
    isAutoDJ: true,
  });
}
let preloadedNext = null;
let preloadingPromise = null;

function getNextQueueSignature(state) {
  if (state.approvedQueue && state.approvedQueue.length > 0) {
    const first = state.approvedQueue[0];
    return 'app:' + (first.id || first.url || first.title || '');
  }
  if (state.pending && state.pending.length > 0) {
    const first = state.pending[0];
    return 'pen:' + String(first.query || first.title || '').trim().toLowerCase();
  }
  if (state.autoDJ) {
    return 'autodj:' + (state.nowPlaying?.id || state.nowPlaying?.title || 'start');
  }
  return 'none';
}

function triggerPrefetch(targetChat = null) {
  setImmediate(() => {
    try {
      prefetchNextTrack(loadState(), targetChat).catch(() => {});
    } catch {}
  });
}

async function prefetchNextTrack(state, targetChat = null) {
  try {
    const sig = getNextQueueSignature(state);
    if (sig === 'none') {
      preloadedNext = null;
      return null;
    }
    if (preloadedNext && preloadedNext.sig === sig && preloadedNext.track) {
      return preloadedNext.track;
    }
    if (preloadingPromise) {
      return preloadingPromise;
    }
    if (typeof searchTracks !== 'function' || typeof prepareTrackForPlay !== 'function') {
      return null;
    }
    preloadingPromise = (async () => {
      try {
        let track = null;
        if (state.approvedQueue && state.approvedQueue.length > 0) {
          const next = state.approvedQueue[0];
          track = { ...next, startedAt: new Date().toISOString() };
        } else if (state.pending && state.pending.length > 0) {
          const first = state.pending[0];
          const queryText = String(first.query || first.title || '').trim();
          const matches = await searchTracks(queryText, 1);
          const picked = matches[0] || {
            id: first.requestId || Date.now().toString(),
            title: queryText,
            artist: 'Unknown',
            durationSec: 180,
            url: queryText,
          };
          track = await prepareTrackForPlay(picked, {
            requestedBy: first.requesterName || 'Queue',
            requestedByJid: targetChat || first.chatJid || null,
            votes: Array.isArray(first.voters) ? first.voters.length : (first.votes || 0),
            approvedBy: 'Queue',
            isAutoDJ: false,
          });
        } else if (state.autoDJ && typeof buildAutoDJTrack === 'function') {
          track = await buildAutoDJTrack(state, targetChat);
        }
        if (track) {
          preloadedNext = { sig, track };
        }
        return track;
      } catch {
        return null;
      } finally {
        preloadingPromise = null;
      }
    })();
    return preloadingPromise;
  } catch {
    return null;
  }
}

  preloadingPromise = (async () => {
    try {
      let track = null;
      if (state.approvedQueue && state.approvedQueue.length > 0) {
        const next = state.approvedQueue[0];
        track = { ...next, startedAt: new Date().toISOString() };
      } else if (state.pending && state.pending.length > 0) {
        const reqItem = state.pending[0];
        const matches = (typeof searchTracks === "function" ? await searchTracks(reqItem.query, 1) : []);
        const picked = matches[0] || {
          id: reqItem.requestId,
          title: reqItem.query,
          artist: 'Unknown',
          durationSec: 180,
          url: reqItem.query,
        };
        track = await prepareTrackForPlay(picked, {
          requestedBy: reqItem.requesterName,
          requestedByJid: targetChat || reqItem.chatJid || null,
          votes: reqItem.voters ? reqItem.voters.length : 0,
          approvedBy: 'Queue',
          isAutoDJ: false,
        });
      } else if (state.autoDJ) {
        track = await buildAutoDJTrack(state, targetChat);
      }
      if (track) {
        preloadedNext = { sig, track };
      }
      return track;
    } catch {
      return null;
    } finally {
      preloadingPromise = null;
    }
  })();

  return preloadingPromise;

async function attachStreamUrl(track) {
  if (!track || typeof resolveAudioStreamUrl !== 'function') return track;
  let targetUrl = track.url || '';
  if (!/^https?:\/\//i.test(targetUrl) && typeof searchTracks === 'function') {
    const queryText = targetUrl || track.title || '';
    if (queryText) {
      const found = await searchTracks(queryText, 1);
      if (found && found[0]) {
        track.title = found[0].title || track.title;
        track.artist = found[0].artist || track.artist;
        track.durationSec = found[0].durationSec || track.durationSec || 180;
        targetUrl = found[0].url || targetUrl;
        track.url = targetUrl;
      }
    }
  }
  if (/^https?:\/\//i.test(targetUrl)) {
    try {
      const rawResolved = await resolveAudioStreamUrl(targetUrl);
      const resolved = typeof rawResolved === "string" ? rawResolved.trim().split(/\r?\n/)[0].trim() : "";
      if (resolved && /^https?:\/\//i.test(resolved)) {
        track.streamUrl = resolved;
      }
    } catch (_) {}
  }
  return track;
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
    const expectedSig = 'pen:' + String(reqItem.query || reqItem.title || '').trim().toLowerCase();
    if (preloadedNext && preloadedNext.sig === expectedSig && preloadedNext.track) {
      state.nowPlaying = {
        ...preloadedNext.track,
        requestedBy: reqItem.requesterName,
        requestedByJid: targetChat || reqItem.chatJid || preloadedNext.track.requestedByJid || null,
        votes: reqItem.voters ? reqItem.voters.length : 0,
        startedAt: new Date().toISOString(),
      };
      preloadedNext = null;
    } else {
      const matches = (typeof searchTracks === "function" ? await searchTracks(reqItem.query, 1) : []);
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
        votes: reqItem.voters ? reqItem.voters.length : 0,
        approvedBy: 'Queue',
        isAutoDJ: false,
      });
    }
    recordPlayedTrack(state, state.nowPlaying);
  } else if (state.autoDJ) {
    const expectedSig = 'autodj:' + (state.nowPlaying?.id || state.nowPlaying?.title || 'start');
    if (preloadedNext && preloadedNext.sig === expectedSig && preloadedNext.track) {
      state.nowPlaying = {
        ...preloadedNext.track,
        startedAt: new Date().toISOString(),
      };
      preloadedNext = null;
    } else {
      state.nowPlaying = await buildAutoDJTrack(state, targetChat);
    }
  } else {
    state.nowPlaying = null;
  }

  if (state.nowPlaying) {
    await attachStreamUrl(state.nowPlaying);
  }
  saveState(state);
  triggerPrefetch(targetChat);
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
    nowPlaying: state.nowPlaying || null,
    pendingCount: Array.isArray(state.pending) ? state.pending.length : 0,
    approvedQueueCount: Array.isArray(state.approvedQueue) ? state.approvedQueue.length : 0,
    rejectedCount: Array.isArray(state.rejected) ? state.rejected.length : 0,
    autoDJ: typeof state.autoDJ === 'boolean' ? state.autoDJ : true,
    fallbackCount: Array.isArray(state.fallbackQueries) ? state.fallbackQueries.length : 0,
    pending: state.pending || [],
    approvedQueue: state.approvedQueue || [],
    rejected: state.rejected || [],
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
  skipCurrentTrack,
  toggleAutoDJ,
  addFallbackQuery,
  getSummary,
  loadState,
};
