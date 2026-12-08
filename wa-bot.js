const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal');

const {
  addPendingRequest,
  voteRequest,
  skipCurrentTrack,
  toggleAutoDJ,
  addFallbackQuery,
  getSummary,
} = require('./jukebox');

const AUTH_DIR = './wa-auth';
const args = process.argv.slice(2);
const pairIdx = args.indexOf('--pair');
const pairPhoneRaw = pairIdx !== -1 ? (args[pairIdx + 1] || '') : '';
const pairPhone = pairPhoneRaw.replace(/\D/g, '');

let pairingRequested = false;

function formatStatusText() {
  const sum = getSummary();
  const lines = [];
  lines.push('*OENTOE JUKEBOX — STATUS*');
  lines.push(`Auto-DJ: *${sum.autoDJ ? 'ON' : 'OFF'}* (${sum.fallbackCount} lagu cadangan)`);
  if (sum.nowPlaying) {
    lines.push(`▶ *Now Playing:* ${sum.nowPlaying.title}${sum.nowPlaying.isAutoDJ ? ' [Auto-DJ]' : ''}`);
    lines.push(`   _${sum.nowPlaying.artist}_ • req: *${sum.nowPlaying.requestedBy}*`);
  } else {
    lines.push('▶ *Now Playing:* Kosong');
  }
  lines.push('');
  lines.push(`*Pending (${sum.pendingCount}):*`);
  lines.push(
    sum.pending.length
      ? sum.pending.map((p) => `  ${p.number}. *${p.query}* — ${p.requesterName} (${p.voters.length} vote)`).join('\n')
      : '  _(kosong)_'
  );
  lines.push('');
  lines.push(`*Approved Queue (${sum.approvedQueueCount}):*`);
  lines.push(
    sum.approvedQueue.length
      ? sum.approvedQueue.map((q, i) => `  ${i + 1}. ${q.title} (req: ${q.requestedBy})`).join('\n')
      : '  _(kosong)_'
  );
  return lines.join('\n');
}

function extractText(msg) {
  const m = msg.message;
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  ).trim();
}

async function isGroupAdminOrSelf(sock, remoteJid, senderJid, keyFromMe) {
  if (keyFromMe) return true;
  if (!remoteJid.endsWith('@g.us')) return true;
  try {
    const meta = await sock.groupMetadata(remoteJid);
    const participant = meta.participants.find((p) => p.id === senderJid);
    return participant?.admin === 'admin' || participant?.admin === 'superadmin';
  } catch {
    return false;
  }
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['Ubuntu', 'Chrome', '22.04.4'],
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (pairPhone && !state.creds.registered && !pairingRequested && (qr || connection === 'connecting')) {
      pairingRequested = true;
      try {
        await new Promise((r) => setTimeout(r, 1500));
        const code = await sock.requestPairingCode(pairPhone);
        const formatted = code.match(/.{1,4}/g)?.join('-') || code;
        console.log(`\nKODE PAIRING WA (${pairPhone}): ${formatted}\n`);
      } catch (e) {
        pairingRequested = false;
        console.error('Gagal meminta kode pairing:', e.message);
      }
    } else if (!pairPhone && qr) {
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      console.log('Oentoe Jukebox Bot terhubung ke WhatsApp! Web player di http://localhost:3000');
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      if (shouldReconnect) {
        pairingRequested = false;
        setTimeout(() => startBot(), 3000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      if (!msg.message) continue;
      const text = extractText(msg);
      if (!text.startsWith('!')) continue;

      const remoteJid = msg.key.remoteJid;
      const senderJid = msg.key.participant || msg.key.remoteJid;
      const pushName = msg.pushName || 'Tamu';

      const parts = text.slice(1).trim().split(/\s+/);
      const cmd = (parts.shift() || '').toLowerCase();
      const argText = parts.join(' ').trim();

      try {
        if (cmd === 'req' || cmd === 'request') {
          if (!argText) {
            await sock.sendMessage(remoteJid, { text: 'Format: `!req <judul / artis / lirik / link>`' }, { quoted: msg });
            continue;
          }
          const item = addPendingRequest(argText, pushName, senderJid, remoteJid);
          await sock.sendMessage(remoteJid, {
            text: `Request #${item.number} masuk: *${item.query}* oleh *${item.requesterName}*. Ketik \`!vote ${item.number}\` untuk dukung.`,
          }, { quoted: msg });
        } else if (cmd === 'vote') {
          const num = Number(argText);
          if (!num) {
            await sock.sendMessage(remoteJid, { text: 'Format: `!vote <nomor>`' }, { quoted: msg });
            continue;
          }
          const updated = voteRequest(num, senderJid);
          if (!updated) {
            await sock.sendMessage(remoteJid, { text: `Nomor antrean #${num} tidak ditemukan.` }, { quoted: msg });
            continue;
          }
          const votes = updated.voters.length;
          const info = votes <= 1 ? ' (vote 1: posisi tetap)' : ` (naik sesuai ${votes} vote)`;
          await sock.sendMessage(remoteJid, {
            text: `Vote tercatat untuk *${updated.query}* — posisi sekarang *#${updated.number}* (${votes} vote)${info}.`,
          }, { quoted: msg });
        } else if (cmd === 'list' || cmd === 'q' || cmd === 'queue') {
          await sock.sendMessage(remoteJid, { text: formatStatusText() }, { quoted: msg });
        } else if (cmd === 'del' || cmd === 'hapus' || cmd === 'rm') {
          const allowed = await isGroupAdminOrSelf(sock, remoteJid, senderJid, Boolean(msg.key.fromMe));
          if (!allowed) {
            await sock.sendMessage(remoteJid, { text: 'Perintah `!del` khusus Host / Admin grup.' }, { quoted: msg });
            continue;
          }
          const num = Number(argText);
          if (!num) {
            await sock.sendMessage(remoteJid, { text: 'Format: `!del <nomor>`' }, { quoted: msg });
            continue;
          }
          const removed = deletePendingRequest(num);
          await sock.sendMessage(remoteJid, {
            text: removed
              ? `Dihapus dari antrean: *${removed.query}* (bekas #${num}).`
              : `Nomor antrean #${num} tidak ditemukan.`,
          }, { quoted: msg });
        } else if (cmd === 'skip' || cmd === 'next') {
          const allowed = await isGroupAdminOrSelf(sock, remoteJid, senderJid, Boolean(msg.key.fromMe));
          if (!allowed) {
            await sock.sendMessage(remoteJid, { text: 'Perintah `!skip` khusus Host / Admin grup.' }, { quoted: msg });
            continue;
          }
          const nextTrack = await skipCurrentTrack(remoteJid);
          await sock.sendMessage(remoteJid, {
            text: nextTrack
              ? `Lagu berikutnya${nextTrack.isAutoDJ ? ' *(Auto-DJ)*' : ''}: *${nextTrack.title}* (${nextTrack.artist}).`
              : 'Lagu di-skip. Antrean kosong & Auto-DJ nonaktif.',
          }, { quoted: msg });
        } else if (cmd === 'auto') {
          const allowed = await isGroupAdminOrSelf(sock, remoteJid, senderJid, Boolean(msg.key.fromMe));
          if (!allowed) {
            await sock.sendMessage(remoteJid, { text: 'Perintah `!auto` khusus Host / Admin grup.' }, { quoted: msg });
            continue;
          }
          let force = null;
          if (['on', '1', 'aktif'].includes(argText.toLowerCase())) force = true;
          if (['off', '0', 'mati'].includes(argText.toLowerCase())) force = false;
          const statusAuto = toggleAutoDJ(force);
          await sock.sendMessage(remoteJid, { text: `Auto-DJ sekarang: *${statusAuto ? 'ON' : 'OFF'}*.` }, { quoted: msg });
        } else if (cmd === 'addbg') {
          const allowed = await isGroupAdminOrSelf(sock, remoteJid, senderJid, Boolean(msg.key.fromMe));
          if (!allowed) {
            await sock.sendMessage(remoteJid, { text: 'Perintah `!addbg` khusus Host / Admin grup.' }, { quoted: msg });
            continue;
          }
          const added = addFallbackQuery(argText);
          await sock.sendMessage(remoteJid, {
            text: added ? `Lagu cadangan Auto-DJ ditambahkan: *${added}*.` : 'Format: `!addbg <judul lagu>`',
          }, { quoted: msg });
        }
      } catch (err) {
        await sock.sendMessage(remoteJid, { text: `Error: ${err.message}` }, { quoted: msg });
      }
    }
  });
}

startBot();
