'use strict';
// Optional encrypted cloud backup. Chats are encrypted on this Mac (backup-crypto.js) and stored in the user's own
// Turso database (turso.js). Nothing here ever throws into a chat path, nothing is deleted anywhere, and no secret
// (token, key, recovery code) is ever put into a status object, a log line or an error message.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { BackupError, generateKey, encodeRecovery, decodeRecovery, encrypt, decrypt, opaqueChatId, contentHmac } = require('./backup-crypto');
const { createClient } = require('./turso');
const { evaluate } = require('./backup-health');
const { writeAtomic, buildBackup, parseImport, hideHome } = require('./archive');
const { MAX_TOTAL, ChatError, deriveTitle, limitTitle } = require('./chats');

const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN, DAY = 24 * HOUR;
const DEBOUNCE_MS = 30 * SEC;
const MAX_DEBOUNCE_MS = 5 * MIN; // a chat that never goes quiet is still saved this often (after the 10 minute floor)
const MIN_GAP_MS = 10 * MIN;
const STARTUP_MS = 10 * SEC;
const BACKOFF_MIN = MIN, BACKOFF_MAX = HOUR;
const LIST_LIMIT = 30;
const LIST_CONCURRENCY = 3;
const MEASURE_TTL = 60 * SEC;
const KINDS = ['local-size', 'remote-size', 'disk-free', 'monthly-writes'];
const CONFIRM_TRIES = 5;
const MAX_PLAIN = 20 * 1024 * 1024; // a chat bigger than this is not uploaded (the cloud database could not hold it)
const LIST_PAGE = 10;               // chats shown per page of the restore list
const LIST_TTL = 60 * SEC;
const SCAN_ROWS = 500;              // most cloud rows tried when a recovery code is checked
const SCAN_PAGE = 20;
const LIST_SCAN = 2000;             // most rows looked at while building one page of the list
const MISMATCH = 'Your backup key does not match the cloud copy. Backups are paused so nothing new is written with the wrong key. Type your recovery code in the recovery code box in this Backup window, or check that this is the right Turso database.';
const BLOCKING = ['key-mismatch']; // states that stop uploads until fixed: shown by the page, never dismissible
const CHAIN_BREAKERS = ['AUTH', 'NET', 'KEY_MISSING', 'KEY_BACKEND']; // these stop a whole run; anything else is one chat's problem

const configFile = () => process.env.RTC_TURSO_FILE || path.join(os.homedir(), '.config', 'round-table', 'turso.json');
const stateFile = () => process.env.RTC_BACKUP_STATE || path.join(os.homedir(), '.config', 'round-table', 'backup-state.json');

// Reads the settings file. null = no file (feature hidden); { problem } = file there but not usable; { url, token } = ok.
function loadConfig(file = configFile()) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e.code === 'ENOENT') return null;
    return { problem: 'The cloud backup settings file could not be read.' };
  }
  if (!st.isFile()) return { problem: 'The cloud backup settings file is not a regular file, so it was not used.' };
  if ((st.mode & 0o077) !== 0) {
    return { problem: `The cloud backup settings file is readable by other users, so it was not used. Run: chmod 600 ${hideHome(file)}` };
  }
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!c || typeof c.url !== 'string' || typeof c.token !== 'string' || !c.url || !c.token) throw new Error('shape');
    return { url: c.url, token: c.token };
  } catch {
    return { problem: 'The cloud backup settings file is not valid. Run node setup-backup.js again.' };
  }
}

// What the page sees when the feature is not set up at all.
const unavailableStatus = () => ({
  available: false, configured: false, enabled: false, keyBackend: null, keyConfirmed: false, restoreTested: false,
  lastBackupAt: null, lastError: null, nextRetryAt: null, pending: 0, host: null, keyMissing: false, paused: null,
  localBytes: null, remoteBytes: null, freeBytes: null, notices: [],
});

const realClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => { const t = setTimeout(fn, Math.min(Math.max(0, ms), 2 ** 31 - 1)); if (t.unref) t.unref(); return t; },
  clearTimeout: t => clearTimeout(t),
};

const DEFAULT_STATE = () => ({
  schema: 1, enabled: false, keyConfirmed: false, restoreTested: false, chats: {}, backoffMs: 0, failures: 0,
  monthly: { ym: '', writes: 0 }, dismissed: {}, lastBackupAt: null, paused: null,
});

const isNum = v => typeof v === 'number' && Number.isFinite(v);

function loadState(file) {
  const s = DEFAULT_STATE();
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!d || typeof d !== 'object' || d.schema !== 1) return s;
    s.enabled = d.enabled === true;
    s.keyConfirmed = d.keyConfirmed === true;
    s.restoreTested = d.restoreTested === true;
    if (d.chats && typeof d.chats === 'object') {
      for (const [id, c] of Object.entries(d.chats)) {
        if (c && typeof c.lastHmac === 'string' && isNum(c.lastAt)) {
          s.chats[id] = { lastHmac: c.lastHmac, lastAt: c.lastAt, lastSnapshotId: typeof c.lastSnapshotId === 'string' ? c.lastSnapshotId : '' };
        }
      }
    }
    if (isNum(d.backoffMs)) s.backoffMs = d.backoffMs;
    if (isNum(d.failures)) s.failures = d.failures;
    if (d.monthly && typeof d.monthly.ym === 'string' && isNum(d.monthly.writes)) s.monthly = { ym: d.monthly.ym, writes: d.monthly.writes };
    if (d.dismissed && typeof d.dismissed === 'object') {
      for (const k of KINDS) {
        const x = d.dismissed[k];
        if (x && isNum(x.at) && isNum(x.value)) s.dismissed[k] = { at: x.at, value: x.value };
      }
    }
    if (isNum(d.lastBackupAt)) s.lastBackupAt = d.lastBackupAt;
    if (d.paused === 'key-mismatch') s.paused = d.paused; // a restart must not forget that uploads were stopped on purpose
  } catch { /* missing or damaged: start fresh */ }
  return s;
}

const GENERIC = 'Cloud backup ran into a problem. Your chats on this Mac are not affected.';

function createBackupService(opts = {}) {
  const {
    store, keystore, config, clock = realClock, fetchImpl, importChats, redact = s => s,
    appVersion = 'unknown', log = console.log,
  } = opts;
  const statePath = opts.statePath || stateFile();
  const statfs = opts.statfs || ((p) => fs.promises.statfs(p));
  const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : () => {};

  const state = loadState(statePath);
  const timers = new Map();      // chatId -> { handle, first }
  const parked = { ids: new Set(), sweep: false }; // work waiting for the end of a backoff
  let client = null, clientProblem = null;
  let initPromise = null;
  let key = null;
  let lastError = null;
  let nextRetryAt = null;
  let remoteBytes = null;
  let measures = { at: -Infinity, localBytes: null, freeBytes: null };
  let started = false;
  let unsubscribe = null;
  let startupTimer = null, hourTimer = null, dayTimer = null, retryTimer = null;
  let chain = Promise.resolve();
  let manualRunning = false;
  let confirmFails = [];
  let confirming = false, restoring = false;
  let keyMissing = false;
  let paused = state.paused;              // 'key-mismatch' while uploads are stopped on purpose; only a key fix clears it (kept in the state file)
  let keyChecked = false;                 // the key has been tried against the cloud copy since this process started
  let clearTimer_ = null;
  let needsSweep = false;                 // a check found something to upload again: the next hourly tick does a full sweep
  let listCache = null, listChain = Promise.resolve();
  const chatFails = new Map();            // chatId -> { n, until }: a chat that failed on its own backs off on its own
  const tooLarge = new Set();             // chats over MAX_PLAIN
  const queued = new Set();               // chat ids inside a running background job
  let sweepsQueued = 0;
  const local = new Map();                // notices from checks (not from sizes): kind -> { kind, level, message }
  const hushed = new Set();               // local notices dismissed this session
  const warned = new Set();

  const hasConfig = !!(config && config.url && config.token);
  if (config && config.problem) clientProblem = config.problem;
  if (hasConfig) {
    try { client = createClient({ url: config.url, token: config.token, fetchImpl }); } catch (e) {
      clientProblem = e instanceof BackupError ? e.message : 'The cloud database address is not valid.';
    }
  }
  const configured = () => !!client;

  // ---- helpers ----
  const now = () => clock.now();
  const ym = () => new Date(now()).toISOString().slice(0, 7);

  const scrub = s => {
    let out = String(s == null ? '' : s);
    if (hasConfig) {
      out = out.split(config.token).join('[redacted]');
      out = out.split(config.url).join('[database]');
    }
    if (key) {
      out = out.split(key.toString('hex')).join('[redacted]');
      out = out.split(encodeRecovery(key)).join('[redacted]');
    }
    return redact(hideHome(out));
  };

  const asBackupError = e => {
    if (e instanceof BackupError) return e;
    if (e instanceof ChatError) return new BackupError(e.status === 409 ? 'BAD_STATE' : 'BAD_REQUEST', e.message);
    if (e && e.name === 'ArchiveError') return new BackupError('BAD_REQUEST', e.message);
    return new BackupError('BAD_STATE', GENERIC);
  };
  const safeError = e => {
    const b = asBackupError(e);
    return { code: b.code, message: scrub(b.message) };
  };

  function saveState() {
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
      writeAtomic(statePath, JSON.stringify(state, null, 2));
    } catch { /* the next change tries again; never breaks a chat */ }
  }

  function getKey() {
    if (key) return key;
    const k = keystore.getKey(); // may throw BackupError('KEY_BACKEND')
    if (!k) { keyMissing = true; throw new BackupError('KEY_MISSING', 'The backup key is missing on this Mac. Use your recovery code to bring it back.'); }
    key = k; keyMissing = false;
    return key;
  }

  function setPaused(v) { paused = v; state.paused = v; }

  const active = () => configured() && state.enabled && state.keyConfirmed;

  async function ensureInit() {
    if (!initPromise) initPromise = client.init().catch(e => { initPromise = null; throw e; });
    return initPromise;
  }

  // ---- measuring (never touches the network) ----
  function localBytes() {
    let total = 0;
    try {
      for (const n of fs.readdirSync(store.dir)) {
        if (!n.endsWith('.json')) continue;
        try { const st = fs.lstatSync(path.join(store.dir, n)); if (st.isFile()) total += st.size; } catch { /* gone */ }
      }
    } catch { return null; }
    return total;
  }

  async function measure(force = false) {
    if (!force && now() - measures.at < MEASURE_TTL) return;
    let freeBytes = null;
    try { const s = await statfs(store.dir); freeBytes = Number(s.bavail) * Number(s.bsize); if (!Number.isFinite(freeBytes)) freeBytes = null; } catch { /* unknown */ }
    measures = { at: now(), localBytes: localBytes(), freeBytes };
  }

  function monthlyWrites() { return state.monthly.ym === ym() ? state.monthly.writes : 0; }

  function currentNotices() {
    const sizes = evaluate({
      localBytes: measures.localBytes, remoteBytes, freeBytes: measures.freeBytes, monthlyWrites: monthlyWrites(),
      state, now: now(),
    });
    return sizes.concat([...local.values()].filter(n => !hushed.has(n.kind)));
  }

  function setLocal(kind, message) {
    const had = local.get(kind);
    local.set(kind, { kind, level: 'warn', message });
    if (!had || had.message !== message) hushed.delete(kind);
  }
  function syncTooLarge() {
    if (!tooLarge.size) { local.delete('too-large'); return; }
    const n = tooLarge.size;
    setLocal('too-large', `${n === 1 ? 'One chat is' : `${n} chats are`} over 20 MB, which is too large to back up, so ${n === 1 ? 'it is' : 'they are'} not in your cloud copy. Nothing was deleted.`);
  }

  function logNotices(list) {
    const kinds = new Set(list.map(n => n.kind));
    for (const k of [...warned]) if (!kinds.has(k)) warned.delete(k);
    for (const n of list) {
      if (warned.has(n.kind)) continue;
      warned.add(n.kind);
      try { log(`Cloud backup: ${n.message}`); } catch { /* ignore */ }
    }
  }

  async function status() {
    if (!hasConfig && !(config && config.problem)) return unavailableStatus();
    await measure();
    const notices = configured() ? currentNotices() : [];
    if (started) logNotices(paused ? notices.concat([{ kind: paused, message: MISMATCH }]) : notices);
    let host = null;
    if (hasConfig) {
      try {
        const h = new URL(/^[a-z]+:\/\//i.test(config.url) ? config.url.replace(/^libsql:/i, 'https:') : `https://${config.url}`).hostname;
        host = h.endsWith('.turso.io') ? `${h.slice(0, -'.turso.io'.length).slice(0, 6)}…turso.io` : '…';
      } catch { host = null; }
    }
    let ks = null;
    try { ks = keystore.backend(); } catch { ks = null; }
    return {
      available: true,
      configured: configured(),
      enabled: configured() && state.enabled,
      keyBackend: configured() ? ks : null,
      keyConfirmed: configured() && state.keyConfirmed,
      restoreTested: state.restoreTested,
      lastBackupAt: state.lastBackupAt,
      lastError: lastError || (clientProblem ? { code: 'NOT_CONFIGURED', message: scrub(clientProblem), at: now() } : null),
      nextRetryAt,
      keyMissing: configured() && state.enabled && keyMissing,
      paused: configured() && state.enabled ? paused : null,
      pending: new Set([...timers.keys(), ...parked.ids, ...queued]).size + (parked.sweep || sweepsQueued ? 1 : 0),
      host,
      localBytes: measures.localBytes,
      remoteBytes,
      freeBytes: measures.freeBytes,
      notices: notices.map(({ kind, level, message }) => ({ kind, level, message })),
    };
  }

  function notify() {
    status().then(s => onStatus(s), () => {}).catch(() => {});
  }

  // ---- failure handling ----
  function fail(e) {
    const err = safeError(e);
    state.failures = (state.failures || 0) + 1;
    state.backoffMs = Math.min(BACKOFF_MAX, BACKOFF_MIN * 2 ** (state.failures - 1));
    nextRetryAt = now() + state.backoffMs;
    const b = asBackupError(e);
    const server = err.code === 'NET' && !!b.http; // the database answered with an error, so it is not a connection problem
    lastError = {
      code: err.code,
      message: err.code !== 'NET' ? err.message
        : server ? 'Turso had a problem. Backup will try again automatically.'
          : 'Waiting for connection. Backup will try again automatically.',
      at: now(),
      ...(server && { server: true }),
    };
    saveState();
    notify();
  }

  function succeeded(keepError) {
    if (paused) return; // a paused backup is not a healthy one: nothing here may clear the error or the retry state
    state.failures = 0; state.backoffMs = 0; nextRetryAt = null; if (!keepError) lastError = null;
    if (retryTimer) { clock.clearTimeout(retryTimer); retryTimer = null; }
  }

  const inBackoff = () => nextRetryAt !== null && now() < nextRetryAt;

  function armRetry() {
    if (retryTimer) clock.clearTimeout(retryTimer);
    const wait = Math.max(1000, (nextRetryAt || now()) - now());
    retryTimer = clock.setTimeout(() => { retryTimer = null; runParked(); }, wait);
  }

  function snapshotIdFor(k, opaque, hmac, prevId) {
    const h = crypto.createHmac('sha256', k).update(`rtc-snapshot-id\0${opaque}\0${hmac}\0${prevId || ''}`).digest();
    h[6] = (h[6] & 0x0f) | 0x40; h[8] = (h[8] & 0x3f) | 0x80;
    const x = h.subarray(0, 16).toString('hex');
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
  }

  // ---- upload of one chat ----
  async function uploadChat(chatId, force) {
    let chat;
    try { chat = store.read(chatId); } catch { if (tooLarge.delete(chatId)) syncTooLarge(); return 'skipped'; } // gone or unreadable: nothing to save
    if (!chat.messages.length) return 'skipped';
    const k = getKey();
    const plaintext = Buffer.from(JSON.stringify({
      id: chat.id, title: chat.title, createdAt: chat.createdAt, updatedAt: chat.updatedAt, messages: chat.messages,
    }), 'utf8');
    if (plaintext.length > MAX_PLAIN) { if (!tooLarge.has(chatId)) { tooLarge.add(chatId); syncTooLarge(); } return 'skipped'; }
    if (tooLarge.delete(chatId)) syncTooLarge();
    const hmac = contentHmac(k, plaintext);
    const prev = state.chats[chatId];
    if (prev && prev.lastHmac === hmac) return 'skipped';
    const cf = chatFails.get(chatId);
    if (!force && cf && now() < cf.until) return 'skipped'; // this chat is waiting out its own backoff
    if (paused) return 'skipped'; // paused until the key problem is solved
    await ensureInit();
    const opaque = opaqueChatId(k, chatId);
    // Same chat, same content, same previous snapshot: same id, so a retry after a lost answer cannot add a second row.
    const snapshotId = snapshotIdFor(k, opaque, hmac, prev ? prev.lastSnapshotId : '');
    const createdAt = now();
    const envelope = encrypt(k, { snapshotId, chatId: opaque, createdAt, plaintext });
    const size = Buffer.from(envelope.ct, 'base64').length;
    await client.insertSnapshot({
      id: snapshotId, chatId: opaque, createdAt, appVersion, plainHmac: hmac, size, envelope: JSON.stringify(envelope),
    });
    // The row is in the cloud: remember it right away, before anything else can fail, so it is never uploaded twice.
    if (state.monthly.ym !== ym()) state.monthly = { ym: ym(), writes: 0 };
    state.monthly.writes += 1;
    state.chats[chatId] = { lastHmac: hmac, lastAt: createdAt, lastSnapshotId: snapshotId };
    state.lastBackupAt = createdAt;
    chatFails.delete(chatId);
    saveState();
    return 'uploaded';
  }

  // Checks the newest snapshot we know of: still there, and still opens with this Mac's key. The first time it
  // opens and matches, that is the restore test. A problem here never causes a re-upload of the same chat;
  // it only reports (key mismatch) or, if the cloud lost everything, makes the chats upload again.
  async function verify({ recheck = false } = {}) {
    const known = Object.entries(state.chats).filter(([, c]) => c.lastSnapshotId).sort((a, b) => b[1].lastAt - a[1].lastAt);
    if (!known.length) return;
    const c = known[0][1];
    let changed = false;
    try {
      const k = getKey();
      await ensureInit();
      const row = await client.getSnapshot(c.lastSnapshotId);
      if (!row) {
        const { count } = await client.stats();
        if (count === 0) {
          for (const x of Object.values(state.chats)) x.lastHmac = '';
          if (clearTimer_) { clock.clearTimeout(clearTimer_); clearTimer_ = null; }
          state.restoreTested = false; needsSweep = true; changed = true;
          setLocal('cloud-empty', 'Your cloud copy was empty even though backups had been made. Your chats on this Mac are safe and are being uploaded again.');
        } else if (now() - c.lastAt >= MIN) { // a fresh upload that cannot be read yet only gets read again later
          c.lastHmac = ''; state.restoreTested = false; needsSweep = true; changed = true;
          setLocal('cloud-missing', 'A recent backup was missing from the cloud. It will be uploaded again. If this keeps happening, check your Turso database.');
        }
        return;
      }
      let differs = false;
      try {
        open(row, k);
        differs = !!(c.lastHmac && row.plainHmac !== c.lastHmac);
      } catch (e) {
        if (!(e instanceof BackupError) || e.code !== 'DECRYPT_FAILED') throw e;
        state.restoreTested = false; changed = true;
        setPaused('key-mismatch');
        return 'mismatch';
      }
      if (differs) {
        // The row opens with this key, but it is not the one this Mac last wrote. Normally that stops uploads; when the
        // person asks again (typed code or Back up now) the key is proven right, so the stale note is dropped and the chat is saved again.
        if (!(recheck && paused)) { state.restoreTested = false; changed = true; setPaused('key-mismatch'); return 'mismatch'; }
        c.lastHmac = ''; changed = true;
      }
      if (paused) { setPaused(null); changed = true; }
      if (!state.restoreTested) { state.restoreTested = true; changed = true; }
    } catch (e) {
      const b = asBackupError(e);
      if (b.code === 'AUTH') throw e; // a refused token is worth reporting; anything else here is just "could not check now"
    } finally {
      if (changed) { saveState(); notify(); }
    }
  }

  // Is the key on this Mac the one that opens the cloud copy? Looks at the newest known snapshot (verify) or, when this
  // Mac knows none yet, at the newest rows in the cloud. 'mismatch' means paused: nothing may be uploaded.
  async function keyPreflight({ always = false, recheck = false } = {}) {
    if (paused && !always && !recheck) return 'mismatch';
    if (keyChecked && !always && !recheck) return null;
    const k = getKey();
    await ensureInit();
    if (Object.values(state.chats).some(c => c.lastSnapshotId)) {
      if (await verify({ recheck }) === 'mismatch') return 'mismatch';
    } else {
      const r = await scanKey(k, recheck ? SCAN_ROWS : 10);
      if (r === 'mismatch') {
        if (paused !== 'key-mismatch') { state.restoreTested = false; setPaused('key-mismatch'); saveState(); notify(); }
        return 'mismatch';
      }
      if (paused) { setPaused(null); saveState(); notify(); }
    }
    if (paused) return 'mismatch'; // verify could not look right now: still paused
    keyChecked = true;
    return null;
  }

  function chatsToSave() {
    return store.list().filter(c => !c.unreadable && c.messageCount > 0).map(c => c.id);
  }

  async function refreshRemote() {
    try { const s = await client.stats(); remoteBytes = Number(s.totalBytes) || 0; } catch { /* best effort */ }
  }

  // One chat's own failure: it backs off by itself and the rest carry on.
  function chatFailed(id, e) {
    const cf = chatFails.get(id) || { n: 0, until: 0 };
    cf.n += 1;
    cf.until = now() + Math.min(BACKOFF_MAX, BACKOFF_MIN * 2 ** (cf.n - 1));
    chatFails.set(id, cf);
    clearTimer(id);
    const handle = clock.setTimeout(() => { timers.delete(id); background({ ids: [id] }); }, cf.until - now());
    timers.set(id, { handle, first: now() });
  }

  async function uploadMany(ids, { force = false } = {}) {
    let uploaded = 0, skipped = 0, failed = 0, error = null;
    for (const id of ids) {
      const cf = chatFails.get(id);
      if (!(cf && !force && now() < cf.until)) clearTimer(id); // a chat waiting out its own backoff keeps its retry timer
      try {
        if (await uploadChat(id, force) === 'uploaded') uploaded++; else skipped++;
      } catch (e) {
        if (CHAIN_BREAKERS.includes(asBackupError(e).code)) throw e;
        failed++; error = error || e; chatFailed(id, e);
      }
    }
    if (uploaded) { listCache = null; await refreshRemote(); }
    return { uploaded, skipped, failed, error };
  }

  // After a run: a clean run clears the error; a run where single chats failed says so without a long global backoff.
  function settle(r) {
    succeeded(!!r.failed);
    if (r.failed) {
      const b = safeError(r.error);
      lastError = { code: b.code, message: `${r.failed === 1 ? 'One chat' : `${r.failed} chats`} could not be backed up and will be tried again. ${b.message}`, at: now() };
      notify();
    }
    if (r.uploaded) { saveState(); notify(); }
    finishReupload(r);
  }

  // Once every chat is in the cloud again, the "uploading again" notice becomes a short thank-you that clears itself.
  function finishReupload(r) {
    const n = local.get('cloud-empty');
    if (!n || n.done || !r.uploaded || r.failed) return;
    if (!chatsToSave().every(id => tooLarge.has(id) || (state.chats[id] && state.chats[id].lastHmac))) return;
    local.set('cloud-empty', { kind: 'cloud-empty', level: 'warn', message: 'Your chats were uploaded again.', done: true });
    hushed.delete('cloud-empty');
    if (clearTimer_) clock.clearTimeout(clearTimer_);
    clearTimer_ = clock.setTimeout(() => { clearTimer_ = null; local.delete('cloud-empty'); notify(); }, MIN);
    notify();
  }

  // ---- queue: one remote job at a time ----
  function exclusive(fn) {
    const run = chain.then(fn, fn);
    chain = run.then(() => {}, () => {});
    return run;
  }

  // Background job. Never throws. During a backoff the work is parked until the retry time.
  function background(job) {
    if (job.sweep) sweepsQueued++; else for (const id of job.ids) queued.add(id);
    return exclusive(async () => {
      try {
        if (!active()) return;
        if (inBackoff()) { park(job); return; }
        try {
          // The key is tried against the cloud copy before the first upload of this run of the app, for every kind of job.
          const v = await keyPreflight({ always: !!job.sweep });
          if (job.sweep) needsSweep = false;
          if (remoteBytes === null) { await refreshRemote(); notify(); }
          if (v === 'mismatch') return;
          const r = await (job.sweep ? uploadMany(chatsToSave()) : uploadMany(job.ids));
          if (job.sweep || !state.restoreTested) await verify();
          settle(r);
        } catch (e) {
          fail(e);
          park(job);
        }
      } finally {
        if (job.sweep) sweepsQueued--; else for (const id of job.ids) queued.delete(id);
      }
    }).catch(() => {});
  }

  function park(job) {
    if (job.sweep) parked.sweep = true;
    else for (const id of job.ids) parked.ids.add(id);
    armRetry();
  }

  function runParked() {
    if (!active()) return;
    const job = parked.sweep ? { sweep: true } : { ids: [...parked.ids] };
    parked.sweep = false; parked.ids.clear();
    if (job.sweep || job.ids.length) return background(job);
  }

  // ---- per-chat debounce ----
  function clearTimer(id) {
    const t = timers.get(id);
    if (t) { clock.clearTimeout(t.handle); timers.delete(id); }
  }

  function schedule(chatId) {
    const prev = timers.get(chatId);
    const first = prev ? prev.first : now();
    if (prev) clock.clearTimeout(prev.handle);
    const last = state.chats[chatId] ? state.chats[chatId].lastAt : -Infinity;
    const cf = chatFails.get(chatId);
    const due = Math.max(Math.min(now() + DEBOUNCE_MS, first + MAX_DEBOUNCE_MS), last + MIN_GAP_MS, cf ? cf.until : -Infinity);
    const handle = clock.setTimeout(() => { timers.delete(chatId); background({ ids: [chatId] }); }, due - now());
    timers.set(chatId, { handle, first });
  }

  function onChange(evt) {
    try {
      if (!evt || !active()) return;
      if (evt.kind === 'delete') { clearTimer(evt.chatId); if (tooLarge.delete(evt.chatId)) syncTooLarge(); return; } // deleted chats stay in the cloud
      schedule(evt.chatId);
    } catch { /* a chat write must never be disturbed */ }
  }

  // ---- timers ----
  function arm() {
    if (!started || !active()) return;
    if (!startupTimer) startupTimer = clock.setTimeout(() => { startupTimer = null; background({ sweep: true }); }, STARTUP_MS);
    if (!hourTimer) {
      const tick = () => {
        hourTimer = clock.setTimeout(tick, HOUR);
        measure(true).then(notify).catch(() => {});
        if (parked.sweep || parked.ids.size) { if (!inBackoff()) runParked(); return; }
        if (needsSweep) { needsSweep = false; background({ sweep: true }); return; }
        const ids = store.list().filter(c => {
          if (c.unreadable || !c.messageCount) return false;
          const st = state.chats[c.id];
          return !st || !st.lastHmac || (c.updatedAt > st.lastAt && now() - st.lastAt >= MIN_GAP_MS);
        }).map(c => c.id);
        if (ids.length) background({ ids });
      };
      hourTimer = clock.setTimeout(tick, HOUR);
    }
    if (!dayTimer) {
      const day = () => { dayTimer = clock.setTimeout(day, DAY); background({ sweep: true }); };
      dayTimer = clock.setTimeout(day, DAY);
    }
  }

  function start() {
    if (started || !configured()) return;
    started = true;
    unsubscribe = store.onChange(onChange);
    if (state.enabled && state.keyConfirmed) {
      try { log(`Cloud backup is on (${store.count()} chats on this Mac are checked in the background).`); } catch { /* ignore */ }
      arm();
      try { getKey(); } catch { /* shown in the status: key missing or not readable right now */ }
    }
    measure(true).then(() => status()).then(s => logNotices(s.notices)).catch(() => {});
  }

  function stop() {
    started = false;
    if (unsubscribe) { unsubscribe(); unsubscribe = null; }
    for (const t of timers.values()) clock.clearTimeout(t.handle);
    timers.clear();
    for (const h of [startupTimer, hourTimer, dayTimer, retryTimer]) if (h) clock.clearTimeout(h);
    startupTimer = hourTimer = dayTimer = retryTimer = null;
    if (clearTimer_) { clock.clearTimeout(clearTimer_); clearTimer_ = null; }
  }

  // Best effort on quit: saves every chat that is waiting, within a short time.
  async function flush(timeoutMs = 3000) {
    if (!active()) return;
    const ids = new Set([...timers.keys(), ...parked.ids]);
    const wholeSweep = parked.sweep;
    for (const id of ids) clearTimer(id);
    if (!ids.size && !wholeSweep) return;
    const work = exclusive(async () => {
      try {
        if (await keyPreflight() === 'mismatch') return;
        settle(await (wholeSweep ? uploadMany(chatsToSave()) : uploadMany([...ids])));
      } catch (e) { fail(e); }
    }).catch(() => {});
    let timer;
    const timeout = new Promise(r => { timer = clock.setTimeout(r, timeoutMs); });
    await Promise.race([work, timeout]);
    clock.clearTimeout(timer);
  }

  // ---- public actions ----
  function requireConfigured() {
    if (!configured()) throw new BackupError('NOT_CONFIGURED', clientProblem || 'Cloud backup is not set up. Run node setup-backup.js and restart.');
  }

  async function enable() {
    requireConfigured();
    if (state.enabled && state.keyConfirmed) throw new BackupError('BAD_STATE', 'Encrypted backup is already on.');
    // A key that is already here (for example from a first try that was never confirmed) is kept, and its code is
    // shown again. Nothing has been encrypted with an unconfirmed key yet, but rotating it would strand a code the
    // person may already have written down. No await between the last key check and the save: two clicks or two tabs always see the same key.
    let k = keystore.getKey(); // may throw BackupError('KEY_BACKEND')
    const hadKey = !!k;
    if (!k) {
      // No key here. If the cloud already holds backups, a new key would lock them out: the recovery code of the Mac
      // that made them is needed instead. An unreachable cloud cannot be checked, so it stops here too.
      let existing;
      try { await ensureInit(); existing = (await client.listSnapshots({ limit: 1 })).snapshots.length; } catch (e) { throw asBackupError(e); }
      if (existing) throw new BackupError('BAD_STATE', 'Your cloud database already holds encrypted backups, and this Mac does not have their key. Use \u201cAlready use encrypted backup on another Mac?\u201d and type your recovery code. A new key here would make those backups unreadable.');
      k = keystore.getKey(); // looked again after the wait: another click may have made the key meanwhile
    }
    if (!k) {
      k = generateKey();
      try {
        keystore.saveKey(k);
        const back = keystore.getKey();
        if (!back || !back.equals(k)) throw new Error('read-back differs');
      } catch (e) {
        if (e instanceof BackupError && e.code === 'KEY_BACKEND') throw e;
        throw new BackupError('KEY_BACKEND', 'The backup key could not be saved on this Mac, so backup was not turned on.');
      }
    }
    key = k; keyMissing = false;
    if (!state.enabled) { state.enabled = true; state.keyConfirmed = false; saveState(); }
    // A key that was already here may not be the one the cloud copy was made with: look now, so nothing is ever written with a wrong key.
    if (hadKey && !Object.keys(state.chats).length) await checkCurrent(k);
    notify();
    return { recoveryCode: encodeRecovery(k) }; // handed out until the code has been confirmed, never after
  }

  // Looks for one cloud snapshot that opens with the key: first the snapshots this Mac remembers, then the cloud list
  // page by page (small pages, a bounded number of rows), stopping at the first that opens. Rows over the size cap are skipped.
  // -> 'ok' | 'mismatch' (rows seen, none opened) | 'empty' (no rows at all) | 'unchecked' (rows could not be read)
  async function scanKey(k, maxRows = SCAN_ROWS) {
    await ensureInit();
    const tried = new Set();
    let sawRow = false, sawUnreadable = false, listed = 0;
    const tryRow = async id => {
      if (tried.has(id)) return false;
      tried.add(id);
      let full;
      try { full = await client.getSnapshot(id); } catch (e) { if (e instanceof BackupError && e.code === 'TOO_LARGE') return false; throw e; }
      if (!full) return false;
      sawRow = true;
      try { open(full, k); return true; } catch (e) { if (e instanceof BackupError && e.code === 'DECRYPT_FAILED') { sawUnreadable = true; return false; } throw e; }
    };
    const known = Object.values(state.chats).filter(c => c.lastSnapshotId).sort((a, b) => b.lastAt - a.lastAt).slice(0, 20);
    for (const c of known) if (await tryRow(c.lastSnapshotId)) return 'ok';
    let cursor = null;
    while (listed < maxRows) {
      const page = await client.listSnapshots({ limit: SCAN_PAGE, ...(cursor && { cursor }) });
      for (const r of page.snapshots) { listed++; if (await tryRow(r.id)) return 'ok'; }
      if (!page.nextCursor || !page.snapshots.length) break;
      cursor = page.nextCursor;
    }
    if (sawUnreadable) return 'mismatch';
    return listed || sawRow ? 'unchecked' : 'empty';
  }

  async function cloudAcceptsKey(typed) {
    const r = await scanKey(typed);
    if (r === 'ok') return true;
    if (r === 'empty') throw new BackupError('BAD_STATE', 'There is no backup in the cloud yet, so there is nothing to bring back. Turn on encrypted backup to start a new one.');
    if (r === 'mismatch') throw new BackupError('BAD_REQUEST', 'That recovery code does not match the cloud copy. Check it and try again.');
    throw new BackupError('BAD_STATE', 'The cloud copy could not be checked right now. Try again later.');
  }

  // Used where an unreachable cloud must not block the action: a wrong key pauses uploads, anything else is "not known yet"
  // (the first upload checks again).
  async function checkCurrent(k) {
    try {
      if (await scanKey(k, 10) === 'mismatch') { state.restoreTested = false; setPaused('key-mismatch'); saveState(); }
    } catch { /* could not look: the check before the first upload does it */ }
  }

  async function confirmPhrase(code) {
    requireConfigured();
    confirmFails = confirmFails.filter(t => now() - t < MIN);
    if (confirmFails.length >= CONFIRM_TRIES) throw new BackupError('RATE_LIMITED', 'Too many tries. Wait a minute and try again.');
    confirmFails.push(now()); // every try counts, right or wrong
    if (confirming) throw new BackupError('RATE_LIMITED', 'The code is already being checked.');
    confirming = true;
    try {
      const typed = decodeRecovery(code);
      let current = null;
      try { current = key || keystore.getKey(); } catch (e) { if (e instanceof BackupError) throw e; }
      if (!current) {
        // No key on this Mac (a new Mac, or the key was removed). The code must open a real cloud backup before it is kept.
        await cloudAcceptsKey(typed);
        try {
          keystore.saveKey(typed);
          const back = keystore.getKey();
          if (!back || !back.equals(typed)) throw new Error('read-back differs');
        } catch (e) {
          if (e instanceof BackupError && e.code === 'KEY_BACKEND') throw e;
          throw new BackupError('KEY_BACKEND', 'The backup key could not be saved on this Mac.');
        }
        key = typed; keyMissing = false; keyChecked = true;
        state.enabled = true; // the cloud copy opened with this code, so this Mac joins it
      } else {
        if (!state.enabled) throw new BackupError('BAD_STATE', 'Turn on encrypted backup first.');
        if (!paused && !Object.keys(state.chats).length) await checkCurrent(current);
        if (crypto.timingSafeEqual(current, typed)) {
          if (paused) {
            // The typed code is the key already here: look again. If the cloud copy opens with it, the pause was a false alarm.
            key = current;
            if (await keyPreflight({ always: true, recheck: true }) === 'mismatch') throw new BackupError('BAD_REQUEST', 'That recovery code is the one on this Mac, but it does not open your cloud copy. Check it, or check that this is the right Turso database.');
            if (paused) throw new BackupError('BAD_STATE', 'The cloud copy could not be checked right now. Try again later.');
          }
        } else {
          // Only when the cloud copy does not open with the key on this Mac may a typed code replace it, and only if it does open.
          if (!paused) throw new BackupError('BAD_REQUEST', 'That recovery code does not match this backup. Check it and try again.');
          await cloudAcceptsKey(typed);
          try {
            keystore.saveKey(typed);
            const back = keystore.getKey();
            if (!back || !back.equals(typed)) throw new Error('read-back differs');
          } catch (e) {
            if (e instanceof BackupError && e.code === 'KEY_BACKEND') throw e;
            throw new BackupError('KEY_BACKEND', 'The backup key could not be saved on this Mac.');
          }
          current = typed; setPaused(null); state.restoreTested = false; keyChecked = true;
        }
        key = current; keyMissing = false;
      }
      state.keyConfirmed = true;
      succeeded();
      saveState();
      arm();
      background({ sweep: true });
      notify();
    } finally { confirming = false; }
  }

  async function backupNow() {
    requireConfigured();
    if (!state.enabled || !state.keyConfirmed) throw new BackupError('BAD_STATE', 'Turn on encrypted backup and save your recovery code first.');
    if (manualRunning) throw new BackupError('RATE_LIMITED', 'A backup is already running.');
    manualRunning = true;
    try {
      return await exclusive(async () => {
        try {
          if (await keyPreflight({ always: true, recheck: true }) === 'mismatch') { notify(); throw new BackupError('DECRYPT_FAILED', MISMATCH); }
          needsSweep = false;
          const r = await uploadMany(chatsToSave(), { force: true });
          await verify();
          settle(r);
          saveState(); notify();
          return { uploaded: r.uploaded, skipped: r.skipped, ...(r.failed && { failed: r.failed }) };
        } catch (e) { if (!paused) fail(e); throw asBackupError(e); }
      });
    } finally { manualRunning = false; }
  }

  async function mapLimit(items, n, fn) {
    const out = new Array(items.length);
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) { const at = i++; out[at] = await fn(items[at]); }
    }));
    return out;
  }

  function open(row, k = getKey()) {
    const plain = decrypt(k, { snapshotId: row.id, chatId: row.chatId, createdAt: row.createdAt }, row.envelope);
    if (contentHmac(k, plain) !== row.plainHmac) throw new BackupError('DECRYPT_FAILED', 'This backup could not be unlocked with your key.');
    let chat;
    try { chat = JSON.parse(plain.toString('utf8')); } catch { throw new BackupError('DECRYPT_FAILED', 'This backup could not be read.'); }
    if (!chat || typeof chat !== 'object' || !Array.isArray(chat.messages)) throw new BackupError('DECRYPT_FAILED', 'This backup could not be read.');
    return chat;
  }

  // Latest snapshot of each chat, newest chat first, built from the cloud list a page at a time. A row that is too large
  // or does not open is skipped (an older snapshot of that chat can stand in); only a failed connection fails the list.
  async function loadList(c, want) {
    while (c.groups.length < want && !c.done && c.scanned < LIST_SCAN) {
      const page = await client.listSnapshots({ limit: 100, ...(c.cursor && { cursor: c.cursor }) });
      c.cursor = page.nextCursor; c.done = !page.nextCursor;
      c.scanned += page.snapshots.length;
      const byChat = new Map();
      for (const r of page.snapshots) {
        if (c.seen.has(r.chatId)) continue;
        if (!byChat.has(r.chatId)) byChat.set(r.chatId, []);
        byChat.get(r.chatId).push(r);
      }
      const found = await mapLimit([...byChat.values()], LIST_CONCURRENCY, async rows => {
        for (const r of rows) {
          try {
            const full = await client.getSnapshot(r.id);
            if (!full) continue;
            const chat = open(full);
            return {
              chatId: r.chatId,
              item: {
                id: r.id, chatKey: String(r.chatId).slice(0, 12), createdAt: r.createdAt,
                title: redact(typeof chat.title === 'string' ? chat.title.slice(0, 200) : ''),
                messageCount: chat.messages.length, size: r.size,
              },
            };
          } catch (e) {
            if (e instanceof BackupError && (e.code === 'DECRYPT_FAILED' || e.code === 'TOO_LARGE')) { c.skipped++; if (e.code === 'DECRYPT_FAILED') c.undecryptable++; continue; }
            throw e;
          }
        }
        return null;
      });
      for (const f of found) if (f) { c.seen.add(f.chatId); c.groups.push(f.item); }
    }
  }

  // snapshots({cursor}) -> { snapshots, nextCursor }. cursor is how many chats were shown already.
  // Calls run one at a time and the decrypted list is kept for a minute, so repeated clicks do not repeat the work.
  function snapshots(o = {}) {
    const run = listChain.then(() => snapshotsNow(o), () => snapshotsNow(o));
    listChain = run.then(() => {}, () => {});
    return run;
  }
  async function snapshotsNow(o) {
    requireConfigured();
    getKey();
    let offset = 0;
    if (o.cursor != null && o.cursor !== '') {
      if (!/^\d{1,6}$/.test(String(o.cursor))) throw new BackupError('BAD_REQUEST', 'That page of backups does not exist.');
      offset = Number(o.cursor);
    }
    await ensureInit();
    if (!listCache || now() - listCache.at >= LIST_TTL || (offset === 0 && o.fresh)) {
      listCache = { at: now(), groups: [], seen: new Set(), cursor: null, done: false, scanned: 0, skipped: 0, undecryptable: 0 };
    }
    const c = listCache;
    try { await loadList(c, offset + LIST_PAGE); } catch (e) { if (listCache === c) listCache = null; throw e; }
    if (!c.groups.length && c.done && c.undecryptable) {
      listCache = null;
      throw new BackupError('DECRYPT_FAILED', 'None of the backups could be unlocked with the key on this Mac.');
    }
    const page = c.groups.slice(offset, offset + LIST_PAGE);
    const more = offset + LIST_PAGE < c.groups.length || (!c.done && page.length > 0);
    return { snapshots: page, nextCursor: more ? String(offset + page.length) : null };
  }

  // Default importer: same rules as the page's own restore. The server passes the room's importChats instead.
  function defaultImport(entries) {
    if (store.count() + entries.length > MAX_TOTAL) throw new ChatError(409, `There are already ${MAX_TOTAL} chats. Delete some before adding more.`);
    const made = [];
    try {
      for (const e of entries) {
        const title = (e.title && limitTitle(e.title, redact)) || deriveTitle(e.messages, redact);
        const chat = { id: store.newId(), title, createdAt: e.createdAt, updatedAt: e.updatedAt, messages: e.messages };
        store.save(chat, { create: true });
        made.push(chat);
      }
    } catch (e) {
      for (const c of made) { try { store.remove(c.id); } catch { /* nothing more can be done */ } }
      throw e;
    }
    return made.map(c => ({ id: c.id, title: c.title, messageCount: c.messages.length }));
  }

  async function restore(id) {
    requireConfigured();
    if (typeof id !== 'string' || !id || id.length > 100) throw new BackupError('BAD_REQUEST', 'Pick a backup to restore.');
    if (restoring) throw new BackupError('RATE_LIMITED', 'A restore is already running. Wait for it to finish.');
    restoring = true;
    try { return await restoreNow(id); } finally { restoring = false; }
  }
  async function restoreNow(id) {
    getKey();
    await ensureInit();
    const row = await client.getSnapshot(id);
    if (!row) throw new BackupError('BAD_REQUEST', 'That backup was not found.');
    const chat = open(row); // fails closed on a wrong key or any change to the stored data
    let entries;
    try {
      const b = buildBackup([{ title: String(chat.title || ''), createdAt: chat.createdAt, updatedAt: chat.updatedAt, messages: chat.messages }],
        { version: appVersion, updated: 'unknown' }, redact);
      entries = parseImport(JSON.parse(b.content), redact);
    } catch (e) { throw new BackupError('BAD_REQUEST', `That backup cannot be restored: ${scrub(e.message)}`); }
    let created;
    try { created = (importChats || defaultImport)(entries); } catch (e) { throw asBackupError(e); }
    return { created };
  }

  async function dismiss(kind) {
    if (BLOCKING.includes(kind)) return; // a blocking warning stays until the problem is fixed
    if (local.has(kind)) { hushed.add(kind); warned.delete(kind); notify(); return; }
    if (!KINDS.includes(kind)) throw new BackupError('BAD_REQUEST', 'Unknown notice.');
    await measure(true);
    const value = { 'local-size': measures.localBytes, 'remote-size': remoteBytes, 'disk-free': measures.freeBytes, 'monthly-writes': monthlyWrites() }[kind];
    state.dismissed[kind] = { at: now(), value: isNum(value) ? value : 0 };
    saveState();
    warned.delete(kind);
    notify();
  }

  // Waits until the queue is empty (tests).
  const idle = async () => { let c; do { c = chain; await c; } while (c !== chain); };

  return { status, enable, confirmPhrase, backupNow, snapshots, restore, dismiss, flush, start, stop, _idle: idle };
}

module.exports = { createBackupService, loadConfig, unavailableStatus, configFile, stateFile };
