'use strict';

/**
 * Muna pairing server
 * -------------------
 * Creates a WhatsApp pairing code for a phone number, waits for the device to
 * link, then stores the resulting Baileys auth files so the bot can download
 * them with its SESSION_ID.
 *
 * Bot contract:
 *   GET /api/files/fetchv2/:id?apikey=<key>
 *   -> { "status": "success", "data": { "files": { "creds.json": {...}, ... } } }
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const express = require('express');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const API_KEY = process.env.SESSION_API_KEY || 'kordAi.key';
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, '');

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const TMP_DIR = path.join(DATA_DIR, 'tmp');

const PAIR_REQUEST_TIMEOUT_MS = Number(process.env.PAIR_REQUEST_TIMEOUT_MS || 45_000);
const PENDING_TTL_MS = Number(process.env.PENDING_TTL_MS || 15 * 60_000);
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS || 7 * 24 * 60 * 60_000);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizePhone(input) {
  const digits = String(input || '').replace(/\D/g, '');
  // "00" international prefix -> drop it
  return digits.startsWith('00') ? digits.slice(2) : digits;
}

function validId(id) {
  return typeof id === 'string' && /^[a-f0-9]{16,64}$/.test(id);
}

function reasonText(statusCode) {
  switch (statusCode) {
    case 401:
      return 'The session was logged out from WhatsApp. Please pair again.';
    case 403:
      return 'WhatsApp rejected the connection. Please try again.';
    case 408:
      return 'The pairing request timed out. Please try again.';
    case 428:
      return 'WhatsApp closed the connection before it could issue a code. Please try again; if it keeps happening, check the pairing service logs.';
    case 440:
      return 'Another login happened for this account. Please wait a moment and try again.';
    case 500:
      return 'WhatsApp returned a server error. Please try again shortly.';
    case 515:
      return 'WhatsApp linked the device but the connection restart did not finish. Please try pairing again.';
    default:
      return 'The connection closed before pairing finished. Please try again.';
  }
}

async function ensureDirs() {
  await fsp.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  await fsp.chmod(DATA_DIR, 0o700);
  await Promise.all([
    fsp.mkdir(SESSIONS_DIR, { recursive: true, mode: 0o700 }),
    fsp.mkdir(TMP_DIR, { recursive: true, mode: 0o700 }),
  ]);
  await Promise.all([fsp.chmod(SESSIONS_DIR, 0o700), fsp.chmod(TMP_DIR, 0o700)]);
}

// ---------------------------------------------------------------------------
// Baileys loader (supports both CJS and ESM builds)
// ---------------------------------------------------------------------------

let baileysPromise = null;

async function getBaileys() {
  if (!baileysPromise) {
    baileysPromise = (async () => {
      const mod = await import('baileys');
      const api = mod && mod.default && typeof mod.default === 'object' ? mod.default : mod;
      const makeWASocket =
        mod.makeWASocket ||
        (typeof mod.default === 'function' ? mod.default : null) ||
        (mod.default && mod.default.makeWASocket);
      const useMultiFileAuthState = mod.useMultiFileAuthState || (mod.default && mod.default.useMultiFileAuthState);
      const DisconnectReason = mod.DisconnectReason || (mod.default && mod.default.DisconnectReason);
      const Browsers = mod.Browsers || (mod.default && mod.default.Browsers);
      const fetchLatestBaileysVersion =
        mod.fetchLatestBaileysVersion || (mod.default && mod.default.fetchLatestBaileysVersion);

      if (!makeWASocket) throw new Error('The baileys package did not expose makeWASocket');
      if (!useMultiFileAuthState) throw new Error('The baileys package did not expose useMultiFileAuthState');

      return { makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers, fetchLatestBaileysVersion };
    })();
  }
  return baileysPromise;
}

// ---------------------------------------------------------------------------
// Session persistence
// ---------------------------------------------------------------------------

function sessionPath(id) {
  return path.join(SESSIONS_DIR, id + '.json');
}

async function readSessionFiles(dir) {
  const names = await fsp.readdir(dir);
  const files = {};
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(dir, name);
    const stat = await fsp.stat(full);
    if (!stat.isFile() || stat.size === 0) continue;
    try {
      files[name] = JSON.parse(await fsp.readFile(full, 'utf8'));
    } catch {
      // A partially written file is not usable; skip it.
    }
  }
  return files;
}

async function saveSession(session) {
  const tmp = sessionPath(session.id) + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(session), { mode: 0o600 });
  await fsp.chmod(tmp, 0o600);
  await fsp.rename(tmp, sessionPath(session.id));
}

async function loadSession(id) {
  if (!validId(id)) return null;
  try {
    const raw = await fsp.readFile(sessionPath(id), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function deleteSession(id) {
  if (!validId(id)) return;
  try {
    await fsp.unlink(sessionPath(id));
  } catch {}
}

// ---------------------------------------------------------------------------
// Pairing state
// ---------------------------------------------------------------------------

/** @type {Map<string, PairingEntry>} */
const pending = new Map();

function publicEntry(entry) {
  return {
    id: entry.id,
    phone: entry.phone,
    status: entry.status,
    code: entry.code,
    sessionId: entry.status === 'ready' ? 'kord_ai-' + entry.id : null,
    error: entry.error,
    createdAt: entry.createdAt,
  };
}

function closeSocket(entry) {
  if (!entry.sock) return;
  try {
    entry.sock.end(undefined);
  } catch {}
  entry.sock = null;
}

async function removeTempDir(entry) {
  try {
    await fsp.rm(entry.dir, { recursive: true, force: true });
  } catch {}
}

async function disposeEntry(entry) {
  closeSocket(entry);
  await removeTempDir(entry);
}

function scheduleCleanup(entry) {
  const timer = setTimeout(async () => {
    if (pending.get(entry.id) !== entry) return;
    if (entry.status !== 'ready') {
      pending.delete(entry.id);
      await disposeEntry(entry);
    }
  }, PENDING_TTL_MS);
  if (timer.unref) timer.unref();
}

async function runPairing(entry) {
  const { makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers, fetchLatestBaileysVersion } = await getBaileys();

  const { state, saveCreds } = await useMultiFileAuthState(entry.dir);

  let version;
  if (fetchLatestBaileysVersion) {
    try {
      version = (await fetchLatestBaileysVersion()).version;
    } catch {}
  }

  let sock = null;
  let codeRequested = false;
  let finished = false;
  let restartCount = 0;

  const createSocket = () => makeWASocket({
    auth: state,
    version,
    printQRInTerminal: false,
    browser: Browsers && Browsers.ubuntu ? Browsers.ubuntu('Chrome') : ['Ubuntu', 'Chrome', '1.0.0'],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
  });

  const requestCode = async (socket) => {
    if (codeRequested || finished || entry.cancelled) return;
    codeRequested = true;
    try {
      const code = await socket.requestPairingCode(entry.phone);
      if (finished || entry.cancelled || socket !== sock) return;
      entry.code = String(code);
      entry.status = 'code';
      clearTimeout(requestTimeout);
    } catch (err) {
      if (finished || entry.cancelled) return;
      finished = true;
      entry.status = 'error';
      entry.error = 'Could not create a pairing code: ' + err.message;
      clearTimeout(requestTimeout);
      console.warn('[pairing] Could not request WhatsApp pairing code', {
        id: entry.id,
        message: err.message,
      });
      await disposeEntry(entry);
    }
  };

  const handleConnectionUpdate = async (socket, update) => {
    if (entry.cancelled || socket !== sock) return;
    const { connection, lastDisconnect, qr } = update;

    // Baileys emits its QR event only after the initial WhatsApp handshake.
    // Requesting a pairing code on "connecting" sets creds.me too early, so
    // Baileys sends a login payload instead of the required registration one.
    if (qr && !codeRequested && !finished) void requestCode(socket);

    if (connection === 'open') {
      if (finished) return;
      finished = true;
      clearTimeout(requestTimeout);
      entry.status = 'saving';

      try {
        await saveCreds();
        const files = await readSessionFiles(entry.dir);
        const creds = files['creds.json'];
        if (!creds || creds.registered !== true) {
          throw new Error('WhatsApp linked, but no registered credentials were produced.');
        }
        const session = {
          id: entry.id,
          phone: entry.phone,
          createdAt: Date.now(),
          files,
        };
        await saveSession(session);
        entry.status = 'ready';
        entry.error = null;
        const sessionId = 'kord_ai-' + entry.id;
        try {
          await socket.sendMessage(`${entry.phone}@s.whatsapp.net`, {
            text: `Muna is linked to your WhatsApp.\n\nSESSION_ID=${sessionId}\n\nKeep this ID private.`,
          });
        } catch (err) {
          console.warn('[pairing] Could not send the session ID in WhatsApp', {
            id: entry.id,
            message: err.message,
          });
        }
        await removeTempDir(entry);
        if (pending.get(entry.id) === entry) pending.delete(entry.id);
      } catch (err) {
        entry.status = 'error';
        entry.error = err.message;
        await removeTempDir(entry);
      }

      // Never call logout here: that would invalidate the credentials we just
      // saved. Closing the socket is enough.
      closeSocket(entry);
      return;
    }

    if (connection !== 'close') return;
    clearTimeout(requestTimeout);
    if (finished || entry.status === 'ready' || entry.status === 'saving') return;

    const statusCode = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
      ? lastDisconnect.error.output.statusCode
      : undefined;
    const disconnectError = lastDisconnect && lastDisconnect.error;

    if (statusCode === (DisconnectReason && DisconnectReason.restartRequired || 515) &&
      entry.code && restartCount < 2) {
      restartCount += 1;
      console.info('[pairing] WhatsApp requested a post-link reconnect', {
        id: entry.id,
        attempt: restartCount,
      });
      entry.status = 'restarting';

      try {
        await saveCreds();
        await sleep(250);
        if (entry.cancelled || finished || socket !== sock) return;
        sock = createSocket();
        entry.sock = sock;
        attachSocket(sock);
        return;
      } catch (err) {
        console.error('[pairing] Could not reconnect after device link', {
          id: entry.id,
          message: err.message,
        });
        entry.status = 'error';
        entry.error = reasonText(statusCode);
        await disposeEntry(entry);
        return;
      }
    }

    finished = true;
    console.warn('[pairing] WhatsApp connection closed', {
      id: entry.id,
      statusCode: statusCode || null,
      message: disconnectError && disconnectError.message,
    });
    entry.status = 'error';
    entry.error = reasonText(statusCode);
    await removeTempDir(entry);
  };

  function attachSocket(socket) {
    socket.ev.on('creds.update', saveCreds);
    socket.ev.on('connection.update', (update) => {
      void handleConnectionUpdate(socket, update);
    });
  }

  const requestTimeout = setTimeout(() => {
    if (!entry.cancelled && entry.status === 'starting') {
      entry.status = 'error';
      entry.error = 'Timed out while contacting WhatsApp. Please try again.';
      finished = true;
      void disposeEntry(entry);
    }
  }, PAIR_REQUEST_TIMEOUT_MS);
  if (requestTimeout.unref) requestTimeout.unref();

  sock = createSocket();
  entry.sock = sock;
  attachSocket(sock);

  // If already registered (should not happen for a fresh dir), save immediately.
  if (state.creds && state.creds.registered) {
    void requestCode(sock);
  }
}

async function startPairing(rawPhone) {
  const phone = normalizePhone(rawPhone);
  if (!/^\d{7,15}$/.test(phone)) {
    const err = new Error('Enter your phone number with country code (digits only), for example 2348012345678.');
    err.statusCode = 400;
    throw err;
  }

  const id = crypto.randomBytes(12).toString('hex');
  const dir = path.join(TMP_DIR, id);
  await fsp.mkdir(dir, { recursive: true });

  const entry = {
    id,
    phone,
    status: 'starting',
    code: null,
    error: null,
    dir,
    createdAt: Date.now(),
    sock: null,
    cancelled: false,
  };
  pending.set(id, entry);
  scheduleCleanup(entry);

  runPairing(entry).catch(async (err) => {
    entry.status = 'error';
    entry.error = err.message || 'Pairing failed.';
    await disposeEntry(entry);
  });

  return entry;
}

// ---------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------

async function cleanupStaleSessions() {
  const now = Date.now();
  let names;
  try {
    names = await fsp.readdir(SESSIONS_DIR);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(SESSIONS_DIR, name);
    try {
      const stat = await fsp.stat(full);
      if (now - stat.mtimeMs > SESSION_TTL_MS) await fsp.unlink(full);
    } catch {}
  }
}

async function cleanupOrphanTempDirs() {
  const now = Date.now();
  let names;
  try {
    names = await fsp.readdir(TMP_DIR);
  } catch {
    return;
  }
  for (const name of names) {
    if (pending.has(name)) continue;
    const full = path.join(TMP_DIR, name);
    try {
      const stat = await fsp.stat(full);
      if (now - stat.mtimeMs > PENDING_TTL_MS) await fsp.rm(full, { recursive: true, force: true });
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// HTTP app
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime(), pending: pending.size });
});

app.post('/api/pair', async (req, res) => {
  try {
    const entry = await startPairing(req.body && req.body.phone);
    res.status(202).json({ id: entry.id, status: entry.status, phone: entry.phone });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || 'Could not start pairing.' });
  }
});

app.get('/api/pair/:id', (req, res) => {
  const entry = pending.get(req.params.id);
  if (!entry) {
    // It may already have been promoted to a saved session.
    loadSession(req.params.id)
      .then((session) => {
        if (!session) return res.status(404).json({ error: 'Pairing request not found.' });
        return res.json({
          id: session.id,
          phone: session.phone,
          status: 'ready',
          sessionId: 'kord_ai-' + session.id,
          error: null,
          createdAt: session.createdAt,
        });
      })
      .catch(() => res.status(500).json({ error: 'Could not read pairing request.' }));
    return;
  }
  res.json(publicEntry(entry));
});

app.delete('/api/pair/:id', async (req, res) => {
  const entry = pending.get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'Pairing request not found.' });
  if (entry.status === 'saving') {
    return res.status(409).json({ error: 'The device is already linked. Please wait for the session to finish saving.' });
  }

  entry.cancelled = true;
  pending.delete(entry.id);
  await disposeEntry(entry);
  res.status(204).end();
});

// The bot calls this endpoint.
app.get('/api/files/fetchv2/:id', async (req, res) => {
  if (req.query.apikey !== API_KEY) {
    return res.status(401).json({ status: 'error', message: 'Invalid API key.' });
  }
  const session = await loadSession(req.params.id);
  if (!session || !session.files) {
    return res.status(404).json({ status: 'error', message: 'Session not found.' });
  }
  res.json({ status: 'success', data: { files: session.files } });
});

// Convenience endpoint for the site itself; still requires the API key.
app.get('/api/session/:id', async (req, res) => {
  if (req.query.apikey !== API_KEY) {
    return res.status(401).json({ error: 'Invalid API key.' });
  }
  const session = await loadSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'Session not found.' });
  res.json({
    id: session.id,
    phone: session.phone,
    createdAt: session.createdAt,
    sessionId: 'kord_ai-' + session.id,
    files: Object.keys(session.files),
  });
});

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use((req, res) => {
  res.status(404).json({ error: 'Not found.' });
});

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function main() {
  await ensureDirs();
  await cleanupOrphanTempDirs();
  await cleanupStaleSessions();

  const housekeeping = setInterval(async () => {
    await cleanupOrphanTempDirs();
    await cleanupStaleSessions();
  }, 60 * 60_000);
  if (housekeeping.unref) housekeeping.unref();

  app.listen(PORT, HOST, () => {
    console.log(`Muna pairing server listening on ${PUBLIC_URL}`);
    console.log(`Point the bot at this server with KORD_DASH_URL=${PUBLIC_URL}`);
  });
}

process.on('SIGINT', async () => {
  for (const entry of pending.values()) await disposeEntry(entry);
  process.exit(0);
});

process.on('SIGTERM', async () => {
  for (const entry of pending.values()) await disposeEntry(entry);
  process.exit(0);
});

main().catch((err) => {
  console.error('Failed to start pairing server:', err);
  process.exit(1);
});
