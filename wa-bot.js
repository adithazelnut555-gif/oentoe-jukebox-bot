const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const path = require('path');
const {
  addPendingRequest,
  skipCurrentTrack,
  toggleAutoDJ,
  getSummary,
} = require('./jukebox');

const AUTH_DIR = path.join(__dirname, 'auth_info_baileys');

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

async function startWaBot(onStateChange) {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      console.log('[WA BOT] Scan QR berikut untuk menghubungkan WhatsApp:');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') {
      console.log('[WA BOT] Terhubung ke WhatsApp!');
    }
    if (connection === 'close') {
      const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
        ? lastDisconnect.error.output.statusCode
        : null;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      console.log('[WA BOT] Koneksi tertutup. Reconnect:', shouldReconnect);
      if (shouldReconnect) {
        setTimeout(() => startWaBot(onStateChange).catch((e) => console.error('[WA BOT]', e.message)), 3000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages || []) {
      if (!msg.message || msg.key.fromMe) continue;
      const jid = msg.key.remoteJid;
      const body = extractText(msg);
      if (!body.startsWith('.')) continue;

      const [rawCmd, ...rest] = body.slice(1).trim().split(/\s+/);
      const cmd = (rawCmd || '').toLowerCase();
      const senderName = msg.pushName || 'WA User';

      try {
        if (cmd === 'menu' || cmd === 'help') {
          await sock.sendMessage(jid, {
            text:
              '*Oentoe Jukebox WA Bot*\n' +
              '• .req <judul> | <url_yt> — tambah request ke antrean\n' +
              '• .skip — lewati lagu aktif ke antrean/Auto-DJ\n' +
              '• .autodj — nyalakan/matikan Auto-DJ\n' +
              '• .np — cek lagu yang sedang diputar',
          });
        } else if (cmd === 'req' || cmd === 'request') {
          const joined = rest.join(' ');
          const [titlePart, urlPart] = joined.split('|').map((s) => (s || '').trim());
          const urlMatch = (urlPart || joined).match(/https?:\/\/\S+/i);
          const url = urlMatch ? urlMatch[0] : '';
          const title = (titlePart || joined.replace(url, '')).trim() || 'Request WA';

          addPendingRequest({ title, url, requestedBy: senderName });
          if (typeof onStateChange === 'function') onStateChange();
          await sock.sendMessage(jid, { text: `Masuk antrean: *${title}*` });
        } else if (cmd === 'skip' || cmd === 'next') {
          const next = await skipCurrentTrack();
          if (typeof onStateChange === 'function') onStateChange();
          await sock.sendMessage(jid, {
            text: next ? `Sekarang memutar: *${next.title}*` : 'Antrean kosong.',
          });
        } else if (cmd === 'autodj') {
          const mode = toggleAutoDJ();
          if (typeof onStateChange === 'function') onStateChange();
          await sock.sendMessage(jid, { text: `Auto-DJ sekarang: *${mode ? 'ON' : 'OFF'}*` });
        } else if (cmd === 'np' || cmd === 'nowplaying') {
          const sum = getSummary();
          const np = sum.nowPlaying;
          await sock.sendMessage(jid, {
            text: np ? `Sedang diputar: *${np.title}*` : 'Belum ada lagu diputar.',
          });
        }
      } catch (err) {
        await sock.sendMessage(jid, { text: `Gagal memproses perintah: ${err.message}` });
      }
    }
  });

  return sock;
}

module.exports = { startWaBot };
