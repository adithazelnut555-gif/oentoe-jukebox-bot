const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const pino = require('pino');
const readline = require('readline');
const path = require('path');
const {
  addRequest,
  voteById,
  playManual,
  skipTrack,
  toggleAutoDJ,
  getSummary,
} = require('./jukebox');

const AUTH_DIR = path.join(__dirname, 'auth_info_baileys');
let pairingRequested = false;

function askPhone(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (ans) => {
      rl.close();
      resolve(String(ans || '').replace(/\D/g, ''));
    });
  });
}

function extractText(msg) {
  const m = msg && msg.message;
  if (!m) return '';
  return (
    m.conversation ||
    (m.extendedTextMessage && m.extendedTextMessage.text) ||
    (m.imageMessage && m.imageMessage.caption) ||
    (m.videoMessage && m.videoMessage.caption) ||
    ''
  ).trim();
}

function formatListText(sum) {
  const q = Array.isArray(sum.queue) ? sum.queue : [];
  if (!q.length) return 'Antrean kosong. Kirim *!req <judul lagu>* untuk menambah.';
  const lines = q.slice(0, 10).map((item, i) => {
    return `${i + 1}. *${item.title}* (vote: ${item.votes || 1}, oleh: ${item.requestedBy || 'Guest'})`;
  });
  return `*Antrean Jukebox (${q.length})*\n` + lines.join('\n');
}

async function startWaBot(onStateChange, customSkip) {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const runSkip = typeof customSkip === 'function' ? customSkip : skipTrack;

  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['Ubuntu', 'Chrome', '22.04.4'],
  });

  sock.ev.on('creds.update', saveCreds);

  if (!state.creds.registered && !pairingRequested) {
    pairingRequested = true;
    const envPhone = String(process.env.WA_PHONE || '').replace(/\D/g, '');
    setTimeout(async () => {
      try {
        const phone = envPhone || await askPhone('[WA BOT] Masukkan nomor WA (format 628xxx): ');
        if (!phone) {
          console.log('[WA BOT] Nomor WA kosong. Set WA_PHONE=628xxx atau ketik nomornya.');
          return;
        }
        const rawCode = await sock.requestPairingCode(phone);
        const code = String(rawCode || '').trim();
        console.log('====================================');
        console.log('[WA BOT] Kode Tautan WA:', code);
        console.log('Buka WA di HP -> Perangkat Tertaut -> Tautkan dengan nomor telepon');
        console.log('====================================');
      } catch (err) {
        console.error('[WA BOT] Gagal minta pairing code:', err.message);
      }
    }, 1500);
  }

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'connecting') {
      console.log('[WA BOT] Menghubungkan...');
    }
    if (connection === 'open') {
      pairingRequested = false;
      console.log('[WA BOT] Terhubung ke WhatsApp!');
    }
    if (connection === 'close') {
      const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
        ? lastDisconnect.error.output.statusCode
        : null;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      console.log(`[WA BOT] Koneksi putus, kode: ${code || 'unknown'}`);
      if (shouldReconnect) {
        setTimeout(() => startWaBot(onStateChange, runSkip).catch(() => {}), 3500);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages || []) {
      if (!msg.message || msg.key.fromMe) continue;
      const jid = msg.key.remoteJid;
      const text = extractText(msg);
      if (!text.startsWith('!')) continue;

      const [rawCmd, ...rest] = text.slice(1).trim().split(/\s+/);
      const cmd = (rawCmd || '').toLowerCase();
      const sender = msg.pushName || 'WA User';

      try {
        if (cmd === 'help' || cmd === 'menu') {
          await sock.sendMessage(jid, {
            text:
              '*Oentoe Jukebox Interaktif*\n' +
              '• *!req <judul atau link>* — tambah lagu ke antrean\n' +
              '• *!list* — lihat daftar antrean aktif\n' +
              '• *!np* — cek lagu yang sedang diputar\n' +
              '• *!skip* — ganti cepat ke lagu berikutnya\n' +
              '• *!vote <nomor>* — tambah vote lagu di antrean\n' +
              '• *!play <nomor>* — putar manual lagu sesuai nomor\n' +
              '• *!autodj* — nyalakan/matikan Auto-DJ',
          });
        } else if (cmd === 'req' || cmd === 'request') {
          const query = rest.join(' ').trim();
          if (!query) {
            await sock.sendMessage(jid, { text: 'Contoh: *!req Komang Raim Laode*' });
            continue;
          }
          const created = await addRequest({ title: query, requestedBy: sender });
          if (typeof onStateChange === 'function') onStateChange();
          await sock.sendMessage(jid, { text: `Ditambahkan ke antrean: *${created.title}*` });
        } else if (cmd === 'list' || cmd === 'q' || cmd === 'queue') {
          await sock.sendMessage(jid, { text: formatListText(getSummary()) });
        } else if (cmd === 'np' || cmd === 'nowplaying') {
          const np = getSummary().nowPlaying;
          await sock.sendMessage(jid, {
            text: np ? `Sedang diputar: *${np.title}*` : 'Belum ada lagu diputar.',
          });
        } else if (cmd === 'skip' || cmd === 'next') {
          const next = await runSkip();
          if (typeof onStateChange === 'function') onStateChange();
          await sock.sendMessage(jid, {
            text: next ? `Ganti ke: *${next.title}*` : 'Antrean kosong.',
          });
        } else if (cmd === 'vote') {
          const num = Number(rest[0]) - 1;
          const sum = getSummary();
          const item = num >= 0 && sum.queue[num] ? sum.queue[num] : null;
          if (!item) {
            await sock.sendMessage(jid, { text: 'Nomor antrean tidak ditemukan. Cek *!list*.' });
            continue;
          }
          const voted = voteById(item.id);
          if (typeof onStateChange === 'function') onStateChange();
          await sock.sendMessage(jid, { text: `Vote +1 untuk *${voted.title}* (total: ${voted.votes})` });
        } else if (cmd === 'play') {
          const num = Number(rest[0]) - 1;
          const sum = getSummary();
          const item = num >= 0 && sum.queue[num] ? sum.queue[num] : null;
          if (!item) {
            await sock.sendMessage(jid, { text: 'Nomor antrean tidak ditemukan. Cek *!list*.' });
            continue;
          }
          const played = await playManual(item.id);
          if (typeof onStateChange === 'function') onStateChange();
          await sock.sendMessage(jid, { text: `Memutar manual: *${played.title}*` });
        } else if (cmd === 'autodj') {
          const active = toggleAutoDJ();
          if (typeof onStateChange === 'function') onStateChange();
          await sock.sendMessage(jid, { text: `Auto-DJ: *${active ? 'ON' : 'OFF'}*` });
        }
      } catch (err) {
        await sock.sendMessage(jid, { text: `Error: ${err.message}` });
      }
    }
  });

  return sock;
}

module.exports = { startWaBot };
