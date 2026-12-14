const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const path = require('path');
const { addRequest, voteById, playManual, skipTrack, toggleAutoDJ, removeFromQueue, getSummary } = require('./jukebox');

// Nomor yang mau ditautkan (format 628xxxx). Kalau diisi, pakai kode pairing, bukan QR.
const PAIR_NUMBER = String(process.env.WA_NUMBER || '').replace(/\D/g, '');

const AUTH_DIR = path.join(__dirname, 'auth_info_baileys');

// Whitelist nomor lain (selain nomormu sendiri), pisahkan koma. Contoh:
//   WA_ALLOW=6281234567890,6289876543210
// Kosong = semua orang boleh. Pesan dari nomormu sendiri (fromMe) selalu boleh.
const WA_ALLOW = String(process.env.WA_ALLOW || '')
  .split(',')
  .map((s) => s.replace(/\D/g, ''))
  .filter(Boolean);

// Admin tambahan (selain nomormu sendiri), pisahkan koma. Contoh: WA_ADMIN=6281234567890
const WA_ADMIN = String(process.env.WA_ADMIN || '')
  .split(',')
  .map((x) => x.replace(/\D/g, ''))
  .filter(Boolean);
// Perintah yang mengontrol pemutar: hanya host
const HOST_ONLY = new Set(['skip', 'next', 'play', 'autodj', 'del', 'clear']);

function isHost(msg) {
  if (msg.key.fromMe) return true;
  const who = String(msg.key.participant || msg.key.remoteJid || '').split('@')[0].split(':')[0];
  return WA_ADMIN.includes(who);
}

let currentSock = null;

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

function allowed(msg) {
  if (msg.key.fromMe) return true;
  if (!WA_ALLOW.length) return true;
  const who = String(msg.key.participant || msg.key.remoteJid || '').split('@')[0].split(':')[0];
  return WA_ALLOW.includes(who);
}

function formatListText(sum) {
  const q = Array.isArray(sum.queue) ? sum.queue : [];
  if (!q.length) return 'Antrean kosong. Kirim *!req <judul lagu>* untuk menambah.';
  const lines = q
    .slice(0, 10)
    .map((item, i) => `${i + 1}. *${item.title}* (vote: ${item.votes || 1}, oleh: ${item.requestedBy || 'Guest'})`);
  return `*Antrean Jukebox (${q.length})*\n` + lines.join('\n');
}

// skipFn: safeSkip dari server.js (anti skip ganda). Fallback ke skipTrack.
async function startWaBot(onStateChange, skipFn) {
  const doSkip = typeof skipFn === 'function' ? skipFn : skipTrack;
  const changed = () => typeof onStateChange === 'function' && onStateChange();

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const cfg = {
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
  };
  // Versi WA Web terbaru: tanpa ini koneksi sering ditolak (kode 405)
  try {
    const { version } = await fetchLatestBaileysVersion();
    if (version) cfg.version = version;
  } catch (e) {
    console.log('[WA BOT] Gagal ambil versi WA terbaru:', e.message);
  }
  console.log('[WA BOT] Menghubungkan...');
  const sock = makeWASocket(cfg);
  let pairingAsked = false;
  currentSock = sock;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      if (PAIR_NUMBER) {
        if (!pairingAsked) {
          pairingAsked = true;
          sock
            .requestPairingCode(PAIR_NUMBER)
            .then((code) => {
              console.log('\n[WA BOT] KODE PAIRING: ' + String(code).match(/.{1,4}/g).join('-'));
              console.log('Buka WhatsApp > Perangkat tertaut > Tautkan perangkat > Tautkan dengan nomor telepon saja, lalu masukkan kode itu.\n');
            })
            .catch((e) => {
              pairingAsked = false;
              console.log('[WA BOT] Gagal minta kode pairing:', e.message);
            });
        }
      } else {
        console.log('[WA BOT] Scan QR berikut untuk menghubungkan WhatsApp:');
        qrcode.generate(qr, { small: true });
      }
    }
    if (connection === 'open') console.log('[WA BOT] Terhubung ke WhatsApp!');
    if (connection === 'close') {
      const code =
        lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
          ? lastDisconnect.error.output.statusCode
          : null;
      console.log('[WA BOT] Koneksi putus, kode:', code, code === DisconnectReason.loggedOut ? '(logout)' : '(coba lagi 3,5 detik)');
      if (code !== DisconnectReason.loggedOut) {
        // Matikan listener socket lama supaya perintah tidak diproses dobel
        try {
          sock.ev.removeAllListeners();
        } catch {}
        setTimeout(() => startWaBot(onStateChange, skipFn).catch(() => {}), 3500);
      } else {
        console.log('[WA BOT] Logout. Hapus folder auth_info_baileys lalu scan ulang.');
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;
    for (const msg of messages || []) {
      if (!msg.message) continue;
      const jid = msg.key.remoteJid;
      if (!jid || jid === 'status@broadcast') continue;

      // Abaikan pesan lama (history sync / replay saat reconnect)
      const ts = Number(msg.messageTimestamp || 0);
      if (ts && Date.now() / 1000 - ts > 30) continue;

      const text = extractText(msg);
      if (!text.startsWith('!')) continue; // balasan bot tidak diawali "!" jadi tidak loop
      if (!allowed(msg)) continue;

      const [rawCmd, ...rest] = text.slice(1).trim().split(/\s+/);
      const cmd = (rawCmd || '').toLowerCase();
      const sender = msg.key.fromMe ? 'Aku' : msg.pushName || 'WA User';
      const reply = (t) => sock.sendMessage(jid, { text: t });
      if (HOST_ONLY.has(cmd) && !isHost(msg)) {
        await reply('Perintah ini khusus host. Kamu bisa *!req* lagu atau *!vote <nomor>* biar lagunya naik.').catch(() => {});
        continue;
      }

      try {
        if (cmd === 'help' || cmd === 'menu') {
          await reply(
            '*Oentoe Jukebox Interaktif*\n' +
              '• *!req <judul atau link>* — tambah lagu ke antrean\n' +
              '• *!list* — lihat daftar antrean aktif\n' +
              '• *!np* — cek lagu yang sedang diputar\n' +
              '• *!skip* — lagu berikutnya (host)\n' +
              '• *!vote <nomor>* — tambah vote lagu di antrean\n' +
              '• *!play <nomor>* — putar manual lagu sesuai nomor (host)\n' +
              '• *!autodj* — nyalakan/matikan Auto-DJ (host)'
          );
        } else if (cmd === 'req' || cmd === 'request') {
          const query = rest.join(' ').trim();
          if (!query) {
            await reply('Contoh: *!req Komang Raim Laode*');
            continue;
          }
          await reply('Mencari...');
          const created = await addRequest({ title: query, requestedBy: sender });
          changed();
          const pos = getSummary().queue.findIndex((q) => q.id === created.id) + 1;
          await reply(`Ditambahkan ke antrean: *${created.title}*${pos ? ` (urutan #${pos})` : ''}`);
        } else if (cmd === 'list' || cmd === 'q' || cmd === 'queue') {
          await reply(formatListText(getSummary()));
        } else if (cmd === 'np' || cmd === 'nowplaying') {
          const np = getSummary().nowPlaying;
          await reply(np ? `Sedang diputar: *${np.title}*` : 'Belum ada lagu diputar.');
        } else if (cmd === 'skip' || cmd === 'next') {
          const next = await doSkip();
          changed();
          await reply(next ? `Ganti ke: *${next.title}*` : 'Antrean kosong.');
        } else if (cmd === 'vote' || cmd === 'play') {
          const num = Number(rest[0]) - 1;
          const item = num >= 0 ? getSummary().queue[num] : null;
          if (!item) {
            await reply('Nomor antrean tidak ditemukan. Cek *!list*.');
            continue;
          }
          if (cmd === 'vote') {
            const voted = voteById(item.id);
            changed();
            await reply(`Vote +1 untuk *${voted.title}* (total: ${voted.votes})`);
          } else {
            const played = await playManual(item.id);
            changed();
            await reply(played ? `Memutar manual: *${played.title}*` : 'Gagal memutar.');
          }
        } else if (cmd === 'autodj') {
          const active = toggleAutoDJ();
          changed();
          await reply(`Auto-DJ: *${active ? 'ON' : 'OFF'}*`);
        } else if (cmd === 'del') {
          const num = Number(rest[0]) - 1;
          const q = getSummary().queue || [];
          const item = num >= 0 ? q[num] : null;
          if (!item) {
            await reply('Nomor antrean tidak ditemukan. Cek *!list*.');
            continue;
          }
          const removed = removeFromQueue(item.id);
          changed();
          await reply(removed ? `Dihapus dari antrean: *${item.title}*` : 'Gagal menghapus item.');
        } else if (cmd === 'clear') {
          const q = getSummary().queue || [];
          let count = 0;
          for (const item of q) {
            if (removeFromQueue(item.id)) count += 1;
          }
          changed();
          await reply(count > 0 ? `Antrean dibersihkan (${count} lagu dihapus).` : 'Antrean sudah kosong.');
        }
      } catch (err) {
        await reply(`Error: ${err.message}`).catch(() => {});
      }
    }
  });

  return sock;
}

module.exports = { startWaBot };
