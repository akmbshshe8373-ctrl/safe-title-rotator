// ╔══════════════════════════════════════════════════╗
// ║  SAFE WHATSAPP TITLE ROTATOR (single account, single gc)  ║
// ║  - hard floor 30s between title changes                   ║
// ║  - bot must be admin in the target group                   ║
// ║  - auto-stop on rate-limit / retry-after / ban signals     ║
// ║  - owner-only DM controls, no flood, no account rotation   ║
// ╚═══════════════════════════════════════════════════════╝
//
// Env:
//   DATA_DIR=/var/data            persistent auth dir (Render disk)
//   PORT=3000                     keep-alive HTTP port
//   OWNER_NUMBERS=9198xxxxxxx     comma-separated owner numbers (digits)
//   TARGET_GROUP_JID=...@g.us     single allowed group (optional; set via DM)
//   ROTATION_NAMES=Name1,Name2    owner-supplied titles
//   ROTATE_INTERVAL_MS=60000      min 30000 (30s hard floor)
//
// DM commands (owner only): .menu .status .start .stop .setdelay <sec>
//   .addname <text>  .names  .setgroup <jid>  .ping  .health

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  fetchLatestBaileysVersion,
  delay
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import fs from 'fs';
import http from 'http';
import path from 'path';

const DATA_DIR = process.env.DATA_DIR || './data';
const PORT = parseInt(process.env.PORT || '3000', 10);
const HARD_FLOOR_MS = 30_000; // non-negotiable safety floor
const INTERVAL_MS = Math.max(HARD_FLOOR_MS, parseInt(process.env.ROTATE_INTERVAL_MS || '60000', 10) || 60000);

const OWNERS = (process.env.OWNER_NUMBERS || '')
  .split(/[,\s]+/).map(s => s.replace(/\D/g, '')).filter(s => s.length >= 8);
const PAIRING_NUMBER = (process.env.PAIRING_NUMBER || '').replace(/\D/g, '');

let targetGroup = (process.env.TARGET_GROUP_JID || '').trim() || null;
let names = (process.env.ROTATION_NAMES || '')
  .split(',').map(s => s.trim()).filter(Boolean);

const startedAt = Date.now();
let sock = null;
let connected = false;
let rotating = false;
let rotateTimer = null;
let nameIndex = 0;
let reconnectAttempts = 0;
let lastStopReason = null;
let pairingCode = null;
let pairingRequested = false;

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const digits = jid => String(jid || '').replace(/\D/g, '');
const isOwner = jid => OWNERS.includes(digits(jid));
const uptimeSec = () => Math.floor((Date.now() - startedAt) / 1000);

const isRateLimitError = (e) => {
  const s = `${e?.message || ''} ${e?.output?.statusCode || ''}`.toLowerCase();
  return ['rate', 'overlimit', '429', 'retry', 'too many', 'temporar', 'banned', 'spam', 'blocked']
    .some(k => s.includes(k));
};

// ── keep-alive / health server ───────────────────
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  if (req.url === '/pair') {
    return res.end(pairingCode
      ? `PAIRING CODE: ${pairingCode}\n\nWhatsApp → Linked Devices → Link with phone number → enter this code.\n`
      : `No pairing code yet. Set PAIRING_NUMBER env and wait for a fresh session.\n`);
  }
  res.end(
    `SAFE ROTATOR ALIVE | uptime ${uptimeSec()}s | ` +
    `rotation ${rotating ? 'ON' : 'OFF'} | target ${targetGroup || 'unset'}\n` +
    `pairing: ${pairingCode || 'none'} (see /pair)\n`
  );
});
server.on('error', e => console.error('[HTTP]', e.message));
server.listen(PORT, () => console.log(`[HTTP] keep-alive on :${PORT}`));

// ── persistence for owner-set group/names/delay ────────────
const STATE_FILE = path.join(DATA_DIR, 'state.json');
function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (s.targetGroup) targetGroup = s.targetGroup;
      if (Array.isArray(s.names) && s.names.length) names = s.names;
      if (s.intervalMs) globalThis._interval = Math.max(HARD_FLOOR_MS, s.intervalMs);
    }
  } catch { console.log('[STATE] using defaults'); }
}
function saveState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify({
      targetGroup, names, intervalMs: globalThis._interval || INTERVAL_MS
    }, null, 2));
  } catch (e) { console.error('[STATE]', e.message); }
}
loadState();
const intervalMs = () => globalThis._interval || INTERVAL_MS;

// ── helpers ───────────────────────────────────────
async function send(jid, text) {
  if (!sock || !connected) return false;
  try { await sock.sendMessage(jid, { text }); return true; }
  catch (e) { console.error('[SEND]', e.message); return false; }
}

async function botIsAdmin(jid) {
  if (!sock || !jid) return false;
  try {
    const meta = await sock.groupMetadata(jid);
    const self = sock.user?.id?.split(':')[0] + '@s.whatsapp.net';
    return (meta.participants || []).some(p =>
      (p.id === self || p.lid === self) && (p.admin === 'admin' || p.admin === 'superadmin')
    );
  } catch (e) { console.error('[ADMIN]', e.message); return false; }
}

function stopRotation(reason) {
  if (!rotating && !reason) return;
  rotating = false;
  if (rotateTimer) clearTimeout(rotateTimer);
  rotateTimer = null;
  if (reason) {
    lastStopReason = reason;
    console.log('[ROTATE] stopped:', reason);
    if (targetGroup) send(targetGroup, `⏹ Rotation band: ${reason}`).catch(() => {});
  }
}

async function rotateOnce() {
  if (!rotating) return;
  if (!connected || !sock) { stopRotation('bot offline'); return; }
  if (!targetGroup) { stopRotation('target group set nahi hai'); return; }
  if (!names.length) { stopRotation('koi name set nahi hai'); return; }

  const admin = await botIsAdmin(targetGroup);
  if (!admin) { stopRotation('bot is not admin in target group'); return; }

  const title = names[nameIndex % names.length];
  nameIndex++;
  try {
    await sock.groupUpdateSubject(targetGroup, title);
    console.log(`[ROTATE] #${nameIndex} -> ${title}`);
  } catch (e) {
    if (isRateLimitError(e)) { stopRotation('rate-limit signal — safety stop'); return; }
    console.error('[ROTATE] update failed:', e.message);
  }
  if (rotating) rotateTimer = setTimeout(rotateOnce, intervalMs());
}

const MENU = `╔══ SAFE ROTATOR ══╗
Single account • single group • 30s floor

DM (owner only):
.menu              ye help
.status            live status
.start             rotation shuru
.stop              rotation band
.setdelay <sec>    delay badlo (min 30)
.addname <text>    ek title jodo
.names             saare titles
.setgroup <jid>    target group set karo
.ping              latency
.health            health line

Safety: bot ko group me admin (change-info) hona zaroori hai.
Rate-limit milte hi rotation apne aap ruk jati hai.`;

function statusText() {
  return `╔══ STATUS ══╗
Uptime      : ${uptimeSec()}s
Connected   : ${connected ? 'YES' : 'NO'}
Rotation    : ${rotating ? 'ON' : 'OFF'}
Target GC   : ${targetGroup || 'unset'}
Titles      : ${names.length}
Interval    : ${intervalMs() / 1000}s (floor 30s)
Last stop   : ${lastStopReason || '-'}
Owners      : ${OWNERS.length}`;
}

async function handleCommand(jid, body, sender) {
  const parts = body.trim().split(/\s+/);
  const cmd = (parts[0] || '').toLowerCase();
  const arg = parts.slice(1).join(' ').trim();

  switch (cmd) {
    case '.menu':
    case '.help':
      return send(jid, MENU);
    case '.status':
      return send(jid, statusText());
    case '.health':
      return send(jid, `SAFE ROTATOR ALIVE | uptime ${uptimeSec()}s | ${rotating ? 'ON' : 'OFF'}`);
    case '.ping': {
      const t0 = Date.now();
      const ok = await send(jid, 'pong...');
      if (ok) await send(jid, `latency ${Date.now() - t0}ms`);
      return;
    }
    case '.start': {
      if (!targetGroup) return send(jid, 'Pehle .setgroup <jid> karo.');
      if (!names.length) return send(jid, 'Pehle .addname <text> karo.');
      if (!(await botIsAdmin(targetGroup))) return send(jid, 'Bot ko target group me admin banao (change-info ON).');
      if (rotating) return send(jid, 'Rotation pehle se ON hai.');
      rotating = true;
      lastStopReason = null;
      nameIndex = 0;
      await send(jid, `✅ Rotation START — ${intervalMs()/1000}s interval, ${names.length} titles.`);
      rotateOnce();
      return;
    }
    case '.stop':
      stopRotation('owner ne band kiya');
      return send(jid, '⏹ Rotation STOP.');
    case '.setdelay': {
      const sec = parseInt(arg, 10);
      if (isNaN(sec) || sec < 30) return send(jid, 'Delay minimum 30 second hai.');
      globalThis._interval = sec * 1000;
      saveState();
      return send(jid, `✅ Delay ${sec}s set (floor 30s).`);
    }
    case '.addname': {
      if (!arg) return send(jid, 'Usage: .addname <title>');
      names.push(arg);
      saveState();
      return send(jid, `✅ Title joda (#${names.length}): ${arg}`);
    }
    case '.names':
      return send(jid, names.length
        ? names.map((n, i) => `${i + 1}. ${n}`).join('\n')
        : 'Koi title nahi. .addname <text> se jodo.');
    case '.setgroup': {
      const jid2 = arg.trim();
      if (!jid2.endsWith('@g.us')) return send(jid, 'Group JID chahiye (...@g.us).');
      targetGroup = jid2;
      stopRotation('target group badla gaya');
      saveState();
      return send(jid, `✅ Target group set: ${jid2}`);
    }
    default:
      return send(jid, 'Unknown command. .menu dekho.');
  }
}

// ── WhatsApp connection ───────────────────────────────────────────────────────────────────────────
async function connect() {
  try {
    const { state, saveCreds } = await useMultiFileAuthState(DATA_DIR);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      auth: state,
      version,
      logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 0,
      keepAliveIntervalMs: 25000,
      syncFullHistory: false,
      markOnlineOnConnect: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (u) => {
      const { connection, lastDisconnect } = u;

      if (PAIRING_NUMBER && !pairingRequested && !sock.user?.id) {
        pairingRequested = true;
        await delay(2000);
        try {
          pairingCode = await sock.requestPairingCode(PAIRING_NUMBER);
          console.log(`[WA] PAIRING CODE: ${pairingCode} (${PAIRING_NUMBER})`);
          if (OWNERS[0]) await send(OWNERS[0] + '@s.whatsapp.net',
            `🔑 PAIRING CODE: ${pairingCode}\n📱 ${PAIRING_NUMBER}\n\nWhatsApp → Linked Devices → Link with phone number.`);
        } catch (e) {
          console.error('[PAIR] code error:', e.message);
          pairingRequested = false;
        }
      }

      if (connection === 'open') {
        connected = true;
        reconnectAttempts = 0;
        console.log(`[WA] connected as ${sock.user?.id}`);
        if (OWNERS[0]) await send(OWNERS[0] + '@s.whatsapp.net', '✅ SAFE ROTATOR ONLINE — .menu se commands dekho.');
        return;
      }
      if (connection === 'close') {
        connected = false;
        stopRotation('connection lost');
        const code = (lastDisconnect?.error instanceof Boom)
          ? lastDisconnect.error.output.statusCode : 500;
        if (code === DisconnectReason.loggedOut) {
          console.log('[WA] logged out — manual pairing needed');
          return;
        }
        reconnectAttempts++;
        const wait = Math.min(3000 * reconnectAttempts, 30000);
        console.log(`[WA] reconnect in ${wait}ms (try ${reconnectAttempts})`);
        setTimeout(connect, wait);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      const m = messages?.[0];
      if (!m?.message || m.key.fromMe) return;
      const jid = m.key.remoteJid;
      if (!jid) return;
      const sender = jid.endsWith('@g.us') ? m.key.participant : jid;
      if (!isOwner(sender)) return; // owner-only, DM or group

      const body = (m.message.conversation ||
        m.message.extendedTextMessage?.text || '').trim();
      if (!body.startsWith('.')) return;
      await handleCommand(jid, body, sender);
    });

  } catch (e) {
    console.error('[WA] connect error:', e.message);
    setTimeout(connect, 5000);
  }
}

console.log('╔═════════════════════════════════════════════════════════╗');
console.log('   SAFE WHATSAPP TITLE ROTATOR  (30s floor)');
console.log('╚═══════════════════════════════════════════════╝');
console.log(`[CFG] interval ${intervalMs()/1000}s | owners ${OWNERS.length} | target ${targetGroup || 'unset'}`);
console.log(`[CFG] titles ${names.length}`);
connect();
