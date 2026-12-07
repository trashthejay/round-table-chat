// Where the backup key lives. macOS Keychain when possible, otherwise a private file. Synchronous, no shell.
// Keychain use goes through `security -i` (commands on stdin), so the key never appears in a process argument list.
// Env: RTC_BACKUP_BACKEND=file forces the file; RTC_BACKUP_KEY_FILE overrides the file path.
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const { BackupError } = require('./backup-crypto');

const SERVICE = 'round-table';
const ACCOUNT = 'backup-key';
const TIMEOUT = 5000;
const SECURITY = '/usr/bin/security'; // absolute path: nothing earlier on PATH can stand in for it
const HEX = /^[0-9a-f]{64}$/;

// Which store answered last. Null until one really worked, so the page never claims "Keychain" before it is true.
// A Keychain problem is never remembered: the next call tries the Keychain again.
let lastBackend = null;

const forcedFile = () => process.env.RTC_BACKUP_BACKEND === 'file' || process.platform !== 'darwin';
const defaultFile = () => path.join(os.homedir(), '.config', 'round-table', 'backup-key');
const keyFile = () => process.env.RTC_BACKUP_KEY_FILE || defaultFile();

function backend() { return forcedFile() ? 'file' : lastBackend; }

const UNAVAILABLE = Symbol('keychain-unavailable');
const PREV_ACCOUNT = 'backup-key-prev';

// Returns a Buffer (valid item), null (no item: `security` exit status 44, the only "no key" answer), UNAVAILABLE
// (no `security` program at all) or throws KEY_BACKEND (anything else: denied, locked, timed out, damaged item).
function keychainGet(account = ACCOUNT) {
  let out;
  try {
    out = cp.execFileSync(SECURITY, ['find-generic-password', '-s', SERVICE, '-a', account, '-w'],
      { timeout: TIMEOUT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], shell: false });
  } catch (e) {
    if (e && e.status === 44) return null;
    if (e && e.code === 'ENOENT') return UNAVAILABLE;
    throw new BackupError('KEY_BACKEND', timedOut(e) || (e && e.status === 36)
      ? 'The Mac Keychain did not answer, so the backup key could not be checked. Try again in a moment.'
      : 'The Mac Keychain could not be read, so the backup key could not be checked. Nothing was changed.');
  }
  const hex = String(out).trim();
  if (!HEX.test(hex)) throw new BackupError('KEY_BACKEND', 'A backup key is in the Mac Keychain but it is not a valid key, so it was left untouched. Do not delete it until you have your recovery code.');
  return Buffer.from(hex, 'hex');
}

function keychainSet(buf, account = ACCOUNT) {
  cp.execFileSync(SECURITY, ['-i'], {
    timeout: TIMEOUT, input: `add-generic-password -s ${SERVICE} -a ${account} -U -w ${buf.toString('hex')}\n`,
    stdio: ['pipe', 'ignore', 'ignore'], shell: false,
  });
}

const timedOut = e => !!e && (e.code === 'ETIMEDOUT' || e.signal === 'SIGTERM');

// Before a key is replaced, the old one is kept under another account name. An older copy is moved aside, never overwritten.
function keychainKeepPrev(old) {
  const prev = keychainGet(PREV_ACCOUNT);
  if (prev === UNAVAILABLE) throw new BackupError('KEY_BACKEND', 'The old backup key could not be kept safe, so it was not replaced.');
  if (Buffer.isBuffer(prev)) {
    if (prev.equals(old)) return;
    // The older copy is moved aside under a unique name and read back before anything is replaced.
    const aside = `${PREV_ACCOUNT}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const fail = () => new BackupError('KEY_BACKEND', 'The old backup key could not be kept safe, so it was not replaced.');
    try { keychainSet(prev, aside); } catch { /* judged by the read-back below */ }
    let got;
    try { got = keychainGet(aside); } catch { throw fail(); }
    if (!Buffer.isBuffer(got) || !got.equals(prev)) throw fail();
  }
  try { keychainSet(old, PREV_ACCOUNT); } catch { /* checked below */ }
  const back = keychainGet(PREV_ACCOUNT);
  if (!Buffer.isBuffer(back) || !back.equals(old)) throw new BackupError('KEY_BACKEND', 'The old backup key could not be kept safe, so it was not replaced.');
}

function fileGet() {
  const f = keyFile();
  let st;
  try { st = fs.lstatSync(f); } catch (e) { if (e.code === 'ENOENT') return null; throw new BackupError('KEY_BACKEND', 'The backup key file could not be read.'); }
  const mine = typeof process.getuid !== 'function' || st.uid === process.getuid();
  if (!st.isFile() || (st.mode & 0o077) !== 0 || !mine) {
    throw new BackupError('KEY_BACKEND', 'The backup key file is not private enough, so it was not used. Make it yours and readable only by you (chmod 600) and try again.');
  }
  let hex;
  try { hex = fs.readFileSync(f, 'utf8').trim(); } catch { throw new BackupError('KEY_BACKEND', 'The backup key file could not be read.'); }
  // A file that is there but is not a key is never treated as "no key": it could be a damaged real key, so it is left alone.
  if (!HEX.test(hex)) throw new BackupError('KEY_BACKEND', 'The backup key file exists but is not a valid key, so it was left untouched. Do not delete it until you have your recovery code.');
  return Buffer.from(hex, 'hex');
}

// The old key is kept next to the key file as backup-key.prev (0600). An older .prev is moved aside, never overwritten.
// Writes a new private file and flushes it to disk before the caller renames it into place.
function writeSynced(file, text) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function fileKeepPrev(f, old) {
  const p = `${f}.prev`;
  try {
    let existing = null;
    try { existing = fs.readFileSync(p, 'utf8').trim(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (existing === old.toString('hex')) return;
    if (existing !== null) fs.renameSync(p, `${p}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}`);
    const tmp = `${p}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    try { writeSynced(tmp, old.toString('hex') + '\n'); fs.renameSync(tmp, p); }
    catch (e) { try { fs.unlinkSync(tmp); } catch { /* not created */ } throw e; }
  } catch { throw new BackupError('KEY_BACKEND', 'The old backup key could not be kept safe, so it was not replaced.'); }
}

function fileSet(buf) {
  const f = keyFile();
  const old = fileGet(); // refuses (throws) when a file is there that is unreadable, too open or not a key; never overwrites one silently
  const dir = path.dirname(f);
  const fresh = !fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fresh || f === defaultFile()) { try { fs.chmodSync(dir, 0o700); } catch { /* not ours */ } }
  if (old && !old.equals(buf)) fileKeepPrev(f, old);
  const tmp = `${f}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    writeSynced(tmp, buf.toString('hex') + '\n');
    fs.renameSync(tmp, f);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* not created or already moved */ }
    throw e;
  }
}

function getKey() {
  if (!forcedFile()) {
    const k = keychainGet(); // throws KEY_BACKEND on any failure but "not found"; a Keychain that cannot answer is never read as "no key"
    if (Buffer.isBuffer(k)) { lastBackend = 'keychain'; return k; }
  }
  const k = fileGet();
  if (k) { lastBackend = 'file'; return k; }
  return null;
}

function saveKey(buf) {
  if (!Buffer.isBuffer(buf) || buf.length !== 32) throw new BackupError('BAD_REQUEST', 'That is not a valid backup key.');
  if (!forcedFile()) {
    const existing = keychainGet(); // throws when the Keychain fails or holds something that is not a key: nothing is overwritten
    if (existing !== UNAVAILABLE) {
      if (Buffer.isBuffer(existing) && !existing.equals(buf)) keychainKeepPrev(existing);
      try { keychainSet(buf); } catch { /* judged by the read-back below */ }
      const back = keychainGet();
      if (Buffer.isBuffer(back) && back.equals(buf)) { lastBackend = 'keychain'; return; }
      // A Keychain item may exist, so a file must not quietly take over (the two could then disagree).
      if (Buffer.isBuffer(existing) || Buffer.isBuffer(back)) throw new BackupError('KEY_BACKEND', 'The Mac Keychain would not store the backup key, and the existing key was left as it was.');
      // The Keychain is confirmed empty and refuses writes: the private file is used instead.
    }
  }
  fileSet(buf);
  lastBackend = 'file';
}

module.exports = { getKey, saveKey, backend, _resetForTests: () => { lastBackend = null; } };
