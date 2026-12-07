// Plain node:assert tests for backup crypto, keystore, health, ChatStore.onChange, turso-url and setup-backup.
// Run: node test-crypto.js. Uses only temp directories, never the real Keychain or ~/.config.
process.env.RTC_BACKUP_BACKEND = 'file';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { PassThrough } = require('stream');
const C = require('./backup-crypto');
const { evaluate, THRESHOLDS } = require('./backup-health');
const { validateTursoUrl } = require('./turso-url');
const { ChatStore } = require('./chats');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rtc-crypto-'));
const tests = [];
const test = (n, f) => tests.push([n, f]);
const throwsCode = (f, code) => assert.throws(f, e => e instanceof C.BackupError && e.code === code);
const MB = 1024 * 1024, GB = 1024 * MB, DAY = 86400000;
const key = C.generateKey();
const meta = { snapshotId: 's1', chatId: 'abc', createdAt: 1700000000000 };

test('roundtrip', () => {
  const pt = Buffer.from('héllo 🌍 ' + 'x'.repeat(5000));
  const env = C.encrypt(key, { ...meta, plaintext: pt });
  assert.equal(env.v, 1); assert.equal(env.alg, 'A256GCM');
  assert.equal(Buffer.from(env.nonce, 'base64').length, 12);
  assert.ok(C.decrypt(key, meta, env).equals(pt));
  assert.notEqual(C.encrypt(key, { ...meta, plaintext: pt }).nonce, env.nonce);
  assert.equal(C.decrypt(key, meta, C.encrypt(key, { ...meta, plaintext: Buffer.alloc(0) })).length, 0);
});
test('tamper ct/tag/nonce/AAD fields and wrong key', () => {
  const env = C.encrypt(key, { ...meta, plaintext: Buffer.from('secret') });
  const flip = s => { const b = Buffer.from(s, 'base64'); b[0] ^= 1; return b.toString('base64'); };
  for (const f of ['ct', 'tag', 'nonce']) throwsCode(() => C.decrypt(key, meta, { ...env, [f]: flip(env[f]) }), 'DECRYPT_FAILED');
  throwsCode(() => C.decrypt(key, { ...meta, snapshotId: 's2' }, env), 'DECRYPT_FAILED');
  throwsCode(() => C.decrypt(key, { ...meta, chatId: 'abd' }, env), 'DECRYPT_FAILED');
  throwsCode(() => C.decrypt(key, { ...meta, createdAt: meta.createdAt + 1 }, env), 'DECRYPT_FAILED');
  throwsCode(() => C.decrypt(key, meta, { ...env, v: 2 }), 'DECRYPT_FAILED');
  throwsCode(() => C.decrypt(key, meta, { ...env, alg: 'X' }), 'DECRYPT_FAILED');
  throwsCode(() => C.decrypt(key, meta, null), 'DECRYPT_FAILED');
  throwsCode(() => C.decrypt(key, meta, { ...env, nonce: 'AA==' }), 'DECRYPT_FAILED');
  throwsCode(() => C.decrypt(C.generateKey(), meta, env), 'DECRYPT_FAILED');
});
test('recovery code encode/decode, typos, checksum', () => {
  const code = C.encodeRecovery(key);
  assert.match(code, /^([0-9A-Z]{4}-){13}[0-9A-Z]{3}$/);
  assert.ok(C.decodeRecovery(code).equals(key));
  assert.ok(C.decodeRecovery(code.toLowerCase().replace(/-/g, ' ')).equals(key));
  assert.ok(C.decodeRecovery(`  ${code}  `).equals(key));
  for (let i = 0; i < 20; i++) { const k = C.generateKey(); assert.ok(C.decodeRecovery(C.encodeRecovery(k)).equals(k)); }
  // a changed character must be rejected
  const chars = code.split('');
  const at = chars.findIndex(c => c !== '-');
  chars[at] = chars[at] === 'A' ? 'B' : 'A';
  throwsCode(() => C.decodeRecovery(chars.join('')), 'BAD_REQUEST');
  for (let i = 0; i < code.length; i++) {
    if (code[i] === '-') continue;
    const t = code.slice(0, i) + (code[i] === 'Z' ? 'Y' : 'Z') + code.slice(i + 1);
    throwsCode(() => C.decodeRecovery(t), 'BAD_REQUEST');
  }
  throwsCode(() => C.decodeRecovery(code.slice(0, -1)), 'BAD_REQUEST');
  throwsCode(() => C.decodeRecovery(code + 'A'), 'BAD_REQUEST');
  throwsCode(() => C.decodeRecovery(''), 'BAD_REQUEST');
  throwsCode(() => C.decodeRecovery(null), 'BAD_REQUEST');
  throwsCode(() => C.decodeRecovery('U'.repeat(55)), 'BAD_REQUEST');
});
test('opaqueChatId and contentHmac: deterministic, key dependent', () => {
  const k2 = C.generateKey();
  assert.equal(C.opaqueChatId(key, 'c_1'), C.opaqueChatId(key, 'c_1'));
  assert.match(C.opaqueChatId(key, 'c_1'), /^[0-9a-f]{64}$/);
  assert.notEqual(C.opaqueChatId(key, 'c_1'), C.opaqueChatId(key, 'c_2'));
  assert.notEqual(C.opaqueChatId(key, 'c_1'), C.opaqueChatId(k2, 'c_1'));
  const b = Buffer.from('data');
  assert.equal(C.contentHmac(key, b), C.contentHmac(key, Buffer.from('data')));
  assert.notEqual(C.contentHmac(key, b), C.contentHmac(k2, b));
  assert.notEqual(C.contentHmac(key, b), C.contentHmac(key, Buffer.from('datb')));
});
test('subkey separation', () => {
  assert.ok(!C.subkey(key, 'enc').equals(C.subkey(key, 'mac')));
  assert.ok(!C.subkey(key, 'enc').equals(key));
  assert.ok(C.subkey(key, 'enc').equals(C.subkey(key, 'enc')));
  throwsCode(() => C.subkey(Buffer.alloc(5), 'enc'), 'KEY_MISSING');
});

// ---- keystore ----
const freshKs = () => { delete require.cache[require.resolve('./keystore')]; return require('./keystore'); };
test('keystore file backend: modes, roundtrip, refuses looser mode', () => {
  const dir = path.join(tmp, 'ks1', 'cfg');
  const f = path.join(dir, 'backup-key');
  process.env.RTC_BACKUP_KEY_FILE = f;
  const ks = freshKs();
  assert.equal(ks.backend(), 'file');
  assert.equal(ks.getKey(), null);
  ks.saveKey(key);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.ok(ks.getKey().equals(key));
  fs.chmodSync(f, 0o644);
  throwsCode(() => ks.getKey(), 'KEY_BACKEND');
  fs.chmodSync(f, 0o640);
  throwsCode(() => ks.getKey(), 'KEY_BACKEND');
  fs.chmodSync(f, 0o600);
  assert.ok(ks.getKey().equals(key));
  throwsCode(() => ks.saveKey(Buffer.alloc(3)), 'BAD_REQUEST');
  assert.ok(!fs.readdirSync(dir).some(n => n.endsWith('.tmp')));
});
function withDarwin(execStub, fn) {
  const origExec = cp.execFileSync;
  const plat = Object.getOwnPropertyDescriptor(process, 'platform');
  const backend = process.env.RTC_BACKUP_BACKEND;
  delete process.env.RTC_BACKUP_BACKEND;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  cp.execFileSync = execStub;
  try { fn(); } finally {
    cp.execFileSync = origExec; Object.defineProperty(process, 'platform', plat); process.env.RTC_BACKUP_BACKEND = backend;
  }
}
test('keystore keychain path (stubbed) uses stdin, not argv, and file fallback on failure/timeout', () => {
  process.env.RTC_BACKUP_KEY_FILE = path.join(tmp, 'ks2', 'backup-key');
  // working fake keychain
  let item = null; const calls = [];
  withDarwin((cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (args[0] === '-i') { item = /-w ([0-9a-f]{64})/.exec(opts.input)[1]; return ''; }
    if (item === null) { const e = new Error('nf'); e.status = 44; throw e; }
    return item + '\n';
  }, () => {
    const ks = freshKs();
    assert.equal(ks.backend(), null, 'never claims keychain before one attempt worked');
    assert.equal(ks.getKey(), null);
    assert.equal(ks.backend(), null);
    ks.saveKey(key);
    assert.ok(ks.getKey().equals(key));
    assert.equal(ks.backend(), 'keychain');
    assert.ok(!fs.existsSync(process.env.RTC_BACKUP_KEY_FILE));
    for (const c of calls) {
      assert.equal(c.cmd, '/usr/bin/security'); assert.equal(c.opts.timeout, 5000); assert.ok(!c.opts.shell);
      assert.ok(!c.args.join(' ').includes(key.toString('hex')));
    }
  });
  // no `security` program at all (ENOENT): the private file is used
  withDarwin(() => { const e = new Error('spawnSync security ENOENT'); e.code = 'ENOENT'; throw e; }, () => {
    const ks = freshKs();
    assert.equal(ks.getKey(), null);
    ks.saveKey(key);
    assert.equal(ks.backend(), 'file');
    assert.ok(ks.getKey().equals(key));
    assert.equal(fs.statSync(process.env.RTC_BACKUP_KEY_FILE).mode & 0o777, 0o600);
  });
  // any other security failure is an error, never "no key" and never a quiet file fallback
  process.env.RTC_BACKUP_KEY_FILE = path.join(tmp, 'ks3', 'backup-key');
  for (const mk of [() => new Error('boom'), () => Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }), () => Object.assign(new Error('denied'), { status: 51 }), () => Object.assign(new Error('locked'), { status: 36 })]) {
    withDarwin(() => { throw mk(); }, () => {
      const ks = freshKs();
      throwsCode(() => ks.getKey(), 'KEY_BACKEND');
      throwsCode(() => ks.saveKey(key), 'KEY_BACKEND');
      assert.ok(!fs.existsSync(process.env.RTC_BACKUP_KEY_FILE), 'no file written behind a failing Keychain');
    });
  }
  // keychain claims success but reads back something else: an error, not a file fallback
  process.env.RTC_BACKUP_KEY_FILE = path.join(tmp, 'ks4', 'backup-key');
  withDarwin((c, a) => a[0] === '-i' ? '' : C.generateKey().toString('hex'), () => {
    const ks = freshKs();
    throwsCode(() => ks.saveKey(key), 'KEY_BACKEND');
    assert.ok(!fs.existsSync(process.env.RTC_BACKUP_KEY_FILE));
  });
});

// A stateful fake `security`: accounts -> hex. failWrite makes every write silently do nothing (denied).
function fakeSecurity(items, o = {}) {
  return (cmd, args, opts) => {
    if (args[0] === '-i') {
      if (o.failWrite) return '';
      const m = /-a (\S+) -U -w ([0-9a-f]{64})/.exec(opts.input);
      items.set(m[1], m[2]); return '';
    }
    const acct = args[args.indexOf('-a') + 1];
    if (!items.has(acct)) { const e = new Error('nf'); e.status = 44; throw e; }
    return items.get(acct) + '\n';
  };
}
test('keystore Keychain: only "not found" means no key; a bad item is never overwritten; denied writes do not fall back to a file', () => {
  process.env.RTC_BACKUP_KEY_FILE = path.join(tmp, 'ks7', 'backup-key');
  const items = new Map();
  withDarwin(fakeSecurity(items), () => {
    const ks = freshKs();
    assert.equal(ks.getKey(), null); // status 44
  });
  // an item that is not 64 hex: error, left untouched
  items.set('backup-key', 'not-a-key');
  withDarwin(fakeSecurity(items), () => {
    const ks = freshKs();
    throwsCode(() => ks.getKey(), 'KEY_BACKEND');
    throwsCode(() => ks.saveKey(key), 'KEY_BACKEND');
    assert.equal(items.get('backup-key'), 'not-a-key');
    assert.ok(!fs.existsSync(process.env.RTC_BACKUP_KEY_FILE));
  });
  // a valid item exists and the write is denied: error, the old key stays, no file appears
  const old = C.generateKey();
  items.clear(); items.set('backup-key', old.toString('hex'));
  withDarwin(fakeSecurity(items, { failWrite: true }), () => {
    const ks = freshKs();
    throwsCode(() => ks.saveKey(key), 'KEY_BACKEND');
    assert.equal(items.get('backup-key'), old.toString('hex'));
    assert.ok(!fs.existsSync(process.env.RTC_BACKUP_KEY_FILE));
  });
  // no item and writes denied: nothing may exist in the Keychain, so the private file is used
  items.clear();
  withDarwin(fakeSecurity(items, { failWrite: true }), () => {
    const ks = freshKs();
    ks.saveKey(key);
    assert.equal(ks.backend(), 'file');
    assert.ok(ks.getKey().equals(key));
  });
});
test('keystore: the old key is kept (0600 file or a second Keychain account) before a key is replaced; never logged', () => {
  const logs = [];
  const origLog = console.log, origErr = console.error;
  console.log = (...a) => logs.push(a.join(' ')); console.error = (...a) => logs.push(a.join(' '));
  try {
    const dir = path.join(tmp, 'ks8');
    const f = path.join(dir, 'backup-key');
    process.env.RTC_BACKUP_KEY_FILE = f;
    const ks = freshKs();
    const k1 = C.generateKey(), k2 = C.generateKey(), k3 = C.generateKey();
    ks.saveKey(k1);
    assert.ok(!fs.existsSync(f + '.prev'), 'nothing to keep on a first save');
    ks.saveKey(k1);
    assert.ok(!fs.existsSync(f + '.prev'), 'saving the same key keeps nothing');
    ks.saveKey(k2);
    assert.equal(fs.readFileSync(f + '.prev', 'utf8').trim(), k1.toString('hex'));
    assert.equal(fs.statSync(f + '.prev').mode & 0o777, 0o600);
    assert.ok(ks.getKey().equals(k2));
    ks.saveKey(k3); // the earlier .prev is moved aside, not lost
    assert.equal(fs.readFileSync(f + '.prev', 'utf8').trim(), k2.toString('hex'));
    const aside = fs.readdirSync(dir).filter(n => n.startsWith('backup-key.prev.') && !n.endsWith('.tmp'));
    assert.equal(aside.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, aside[0]), 'utf8').trim(), k1.toString('hex'));
    // Keychain
    const items = new Map();
    process.env.RTC_BACKUP_KEY_FILE = path.join(tmp, 'ks9', 'backup-key');
    withDarwin(fakeSecurity(items), () => {
      const kc = freshKs();
      kc.saveKey(k1);
      assert.ok(!items.has('backup-key-prev'));
      kc.saveKey(k2);
      assert.equal(items.get('backup-key-prev'), k1.toString('hex'));
      assert.equal(items.get('backup-key'), k2.toString('hex'));
      assert.ok(kc.getKey().equals(k2));
    });
  } finally { console.log = origLog; console.error = origErr; }
  const blob = logs.join('\n');
  for (const k of [key]) assert.ok(!blob.includes(k.toString('hex')));
});

test('keystore Keychain: the aside copy gets a unique name and is read back; a failed read-back aborts before anything is replaced', () => {
  const k1 = C.generateKey(), k2 = C.generateKey(), k3 = C.generateKey(), k4 = C.generateKey();
  process.env.RTC_BACKUP_KEY_FILE = path.join(tmp, 'ks10', 'backup-key');
  const items = new Map();
  const realNow = Date.now; Date.now = () => 1700000000000; // same millisecond every time
  try {
    withDarwin(fakeSecurity(items), () => {
      const kc = freshKs();
      kc.saveKey(k1); kc.saveKey(k2); kc.saveKey(k3); kc.saveKey(k4);
      const asides = [...items.keys()].filter(n => /^backup-key-prev-\d+-[0-9a-f]{6}$/.test(n));
      assert.equal(asides.length, 2, 'no overwrite in one millisecond: ' + [...items.keys()]);
      assert.equal(items.get('backup-key'), k4.toString('hex'));
    });
    // the aside write is silently dropped: the read-back fails and the key is not replaced
    const items2 = new Map([['backup-key', k1.toString('hex')], ['backup-key-prev', k2.toString('hex')]]);
    const base = fakeSecurity(items2);
    withDarwin((cmd, args, opts) => {
      if (args[0] === '-i' && /-a backup-key-prev-/.test(opts.input)) return '';
      return base(cmd, args, opts);
    }, () => {
      const kc = freshKs();
      throwsCode(() => kc.saveKey(k3), 'KEY_BACKEND');
      assert.equal(items2.get('backup-key'), k1.toString('hex'));
      assert.equal(items2.get('backup-key-prev'), k2.toString('hex'));
    });
  } finally { Date.now = realNow; }
});
test('keystore: a Keychain hiccup is an error, never "no key"; honest backend', () => {
  process.env.RTC_BACKUP_KEY_FILE = path.join(tmp, 'ks5', 'backup-key');
  let mode = 'timeout', item = null, calls = 0;
  withDarwin((cmd, args, opts) => {
    calls++;
    if (mode === 'timeout') { const e = new Error('ETIMEDOUT'); e.code = 'ETIMEDOUT'; throw e; }
    if (args[0] === '-i') { item = /-w ([0-9a-f]{64})/.exec(opts.input)[1]; return ''; }
    if (item === null) { const e = new Error('nf'); e.status = 44; throw e; }
    return item + '\n';
  }, () => {
    const ks = freshKs();
    throwsCode(() => ks.getKey(), 'KEY_BACKEND');
    assert.equal(ks.backend(), null);
    throwsCode(() => ks.saveKey(key), 'KEY_BACKEND');
    assert.equal(ks.backend(), null);
    // Keychain healthy again on the very next call: it is asked again (no permanent latch).
    mode = 'ok'; calls = 0;
    ks.saveKey(key);
    assert.ok(calls > 0, 'keychain tried again');
    assert.equal(ks.backend(), 'keychain');
    assert.ok(ks.getKey().equals(key));
  });
});
test('keystore: an unparsable key file is an error and is never overwritten; temp files are exclusive', () => {
  const dir = path.join(tmp, 'ks6');
  const f = path.join(dir, 'backup-key');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(f, 'this is not a key\n', { mode: 0o600 });
  process.env.RTC_BACKUP_KEY_FILE = f;
  const ks = freshKs();
  throwsCode(() => ks.getKey(), 'KEY_BACKEND');
  throwsCode(() => ks.saveKey(key), 'KEY_BACKEND');
  assert.equal(fs.readFileSync(f, 'utf8'), 'this is not a key\n');
  assert.ok(!fs.readdirSync(dir).some(n => n.endsWith('.tmp')));
  // a pre-planted temp name can not be reused or followed (flag wx, random suffix)
  fs.rmSync(f);
  const orig = fs.openSync; const seenFlags = []; const synced = [];
  const origSync = fs.fsyncSync;
  fs.openSync = (p2, fl, m) => { seenFlags.push([String(p2), fl]); return orig(p2, fl, m); };
  fs.fsyncSync = fd => { synced.push(fd); return origSync(fd); };
  try { ks.saveKey(key); } finally { fs.openSync = orig; fs.fsyncSync = origSync; }
  assert.ok(synced.length >= 1, 'the temp file is flushed to disk before the rename');
  assert.ok(seenFlags.some(([p2, fl]) => /\.[0-9a-f]{16}\.tmp$/.test(p2) && fl === 'wx'), JSON.stringify(seenFlags));
  assert.ok(ks.getKey().equals(key));
});

// ---- health ----
test('health thresholds and messages', () => {
  assert.deepEqual(evaluate({ localBytes: 10 * MB, remoteBytes: 10 * MB, freeBytes: 50 * GB, monthlyWrites: 10 }), []);
  assert.deepEqual(evaluate({}), []);
  const all = evaluate({ localBytes: 201 * MB, remoteBytes: GB + 1, freeBytes: 9 * GB, monthlyWrites: 5000001 });
  assert.deepEqual(all.map(n => n.kind), ['local-size', 'remote-size', 'disk-free', 'monthly-writes']);
  for (const n of all) {
    assert.ok(n.level && typeof n.value === 'number');
    assert.match(n.message, /Nothing is deleted automatically\./);
    assert.ok(!/undefined|NaN|\bnull\b|\[object/.test(n.message));
  }
  assert.equal(evaluate({ localBytes: THRESHOLDS['local-size'] }).length, 0); // not strictly over
  assert.equal(evaluate({ freeBytes: THRESHOLDS['disk-free'] }).length, 0);
});
test('health dismiss and re-warn', () => {
  const now = 1e12;
  const st = k => ({ dismissed: { [k]: { at: now - DAY, value: k === 'disk-free' ? 8 * GB : 400 * MB } } });
  assert.equal(evaluate({ localBytes: 450 * MB, state: st('local-size'), now }).length, 0);
  assert.equal(evaluate({ localBytes: 499 * MB, state: st('local-size'), now }).length, 0);
  assert.equal(evaluate({ localBytes: 500 * MB, state: st('local-size'), now }).length, 1); // +25%
  // other kinds unaffected
  assert.equal(evaluate({ localBytes: 450 * MB, remoteBytes: 2 * GB, state: st('local-size'), now }).length, 1);
  // 30 days
  const old = { dismissed: { 'local-size': { at: now - 30 * DAY, value: 400 * MB } } };
  assert.equal(evaluate({ localBytes: 450 * MB, state: old, now }).length, 1);
  const newer = { dismissed: { 'local-size': { at: now - 29 * DAY, value: 400 * MB } } };
  assert.equal(evaluate({ localBytes: 450 * MB, state: newer, now }).length, 0);
  // disk shrinking
  assert.equal(evaluate({ freeBytes: 7 * GB, state: st('disk-free'), now }).length, 0);
  assert.equal(evaluate({ freeBytes: 6 * GB, state: st('disk-free'), now }).length, 1);
  assert.equal(evaluate({ freeBytes: 5 * GB, state: st('disk-free'), now }).length, 1);
  // garbage state is ignored
  assert.equal(evaluate({ localBytes: 450 * MB, state: { dismissed: { 'local-size': 'x' } }, now }).length, 1);
});

// ---- ChatStore.onChange ----
const chat = (id, title = 'T') => ({ id, title, createdAt: 1, updatedAt: 2, messages: [{ id: 1, author: 'You', role: 'user', text: 'hi', ts: 5 }] });
test('ChatStore.onChange fires after save/delete/rename, swallows errors, unsubscribes', () => {
  const store = new ChatStore(path.join(tmp, 'chats'));
  const id = 'c_' + '1'.repeat(16);
  const events = [];
  const off = store.onChange(e => { events.push({ ...e, existed: fs.existsSync(store.file(id)) }); });
  store.save(chat(id), { create: true });
  store.save(chat(id, 'Renamed'), { kind: 'rename' });
  store.save(chat(id, 'Again'));
  store.remove(id);
  assert.deepEqual(events.map(e => e.kind), ['save', 'rename', 'save', 'delete']);
  assert.ok(events.every(e => e.chatId === id));
  assert.deepEqual(events.map(e => e.existed), [true, true, true, false]); // fired after the write/delete
  // a save that does nothing (file gone) does not notify
  const n = events.length;
  assert.equal(store.save(chat(id)), false);
  assert.equal(events.length, n);
  // throwing and async-rejecting listeners never break saves, later listeners still run
  let later = 0;
  store.onChange(() => { throw new Error('bad listener'); });
  store.onChange(async () => { throw new Error('async bad'); });
  store.onChange(() => { later++; });
  assert.doesNotThrow(() => store.save(chat(id), { create: true }));
  assert.equal(later, 1);
  assert.equal(store.read(id).title, 'T');
  // never awaited: a slow async listener returns control immediately
  let finished = false;
  store.onChange(() => new Promise(r => setTimeout(() => { finished = true; r(); }, 50)));
  store.save(chat(id, 'x'));
  assert.equal(finished, false);
  // unsubscribe
  off();
  const before = events.length;
  store.save(chat(id, 'y'));
  assert.equal(events.length, before);
  assert.equal(typeof store.onChange(() => {}), 'function');
  assert.equal(typeof store.onChange(null), 'function');
});

// ---- turso-url ----
test('turso-url validation', () => {
  const ok = s => validateTursoUrl(s);
  assert.equal(ok('https://my-db-me.turso.io'), 'https://my-db-me.turso.io');
  assert.equal(ok('libsql://my-db-me.turso.io'), 'https://my-db-me.turso.io');
  assert.equal(ok('  https://My-Db.Turso.io/ '), 'https://my-db.turso.io');
  for (const bad of ['', '   ', null, 42, 'http://my-db.turso.io', 'https://evil.com', 'https://turso.io', 'https://x.turso.io.evil.com',
    'https://eviltursoio', 'https://u:p@x.turso.io', 'https://x.turso.io:8443', 'https://x.turso.io/v2', 'https://x.turso.io/?a=1',
    'https://x.turso.io#f', 'ftp://x.turso.io', 'https://x.turso.io\\@evil.com', 'https://x.turso.io evil', 'libsql://x.turso.io:443',
    'https://127.0.0.1:8080', 'x.turso.io', 'https://.turso.io', 'https://x.turso.io@evil.com', 'file:///etc/passwd']) {
    throwsCode(() => ok(bad), 'BAD_REQUEST');
  }
  // http loopback only with the test flag
  throwsCode(() => ok('http://127.0.0.1:8080'), 'BAD_REQUEST');
  assert.equal(validateTursoUrl('http://127.0.0.1:8080', { allowTestHttp: true }), 'http://127.0.0.1:8080');
  for (const bad of ['http://127.0.0.1', 'http://localhost:80', 'http://10.0.0.1:80', 'http://127.0.0.1:80/x', 'http://x.turso.io']) {
    throwsCode(() => validateTursoUrl(bad, { allowTestHttp: true }), 'BAD_REQUEST');
  }
});

// ---- setup-backup ----
test('setup-backup prompt details', async () => {
  const setup = require('./setup-backup');
  const input = new PassThrough(); input.isTTY = true; const raw = []; input.setRawMode = v => raw.push(v);
  const output = new PassThrough(); let shown = '';
  output.on('data', d => { shown += d; });
  const p = setup.ask('Token: ', { input, output, hidden: true });
  input.write('abcX\u007fdef\r');
  assert.equal(await p, 'abcdef');
  assert.deepEqual(raw, [true, false]);
  assert.ok(!/[abcdef]/.test(shown.replace('Token: ', '')), 'typed characters must not be echoed');
  // visible prompt echoes
  const i2 = new PassThrough(), o2 = new PassThrough(); let s2 = '';
  o2.on('data', d => { s2 += d; });
  const p2 = setup.ask('URL: ', { input: i2, output: o2 });
  i2.write('hello\n');
  assert.equal(await p2, 'hello');
  assert.ok(!s2.replace('URL: ', '').includes('hello'), 'no double echo: the terminal shows typed text itself');
  // both answers in one chunk feed two questions
  const i4 = new PassThrough(), o4 = new PassThrough(); o4.resume();
  i4.write('first\nsecond\n');
  assert.equal(await setup.ask('A: ', { input: i4, output: o4 }), 'first');
  assert.equal(await setup.ask('B: ', { input: i4, output: o4 }), 'second');
  // end of input before an answer is an error
  const i5 = new PassThrough(), o5 = new PassThrough(); o5.resume();
  const p5 = setup.ask('A: ', { input: i5, output: o5 });
  i5.end();
  await assert.rejects(p5, e => e.code === 'EOF');
  // Ctrl-D in raw mode
  const i6 = new PassThrough(); i6.isTTY = true; i6.setRawMode = () => {};
  const p6 = setup.ask('T: ', { input: i6, output: new PassThrough(), hidden: true });
  i6.write('\u0004');
  await assert.rejects(p6, e => e.code === 'EOF');
  // ctrl-c cancels
  const i3 = new PassThrough(); i3.isTTY = true; i3.setRawMode = () => {};
  const p3 = setup.ask('T: ', { input: i3, output: new PassThrough(), hidden: true });
  i3.write('ab\u0003');
  await assert.rejects(p3, /Cancelled/);
  assert.throws(() => setup.validateToken('  '), /empty/);
  assert.throws(() => setup.validateToken('a b'), /not allowed/);
  assert.equal(setup.validateToken(' tok.en-1 '), 'tok.en-1');
});
test('setup-backup main writes 0600 file in 0700 dir and never prints token', async () => {
  const setup = require('./setup-backup');
  const file = path.join(tmp, 'setup', 'cfg', 'turso.json');
  const input = new PassThrough(); input.isTTY = true; input.setRawMode = () => {};
  const output = new PassThrough(); let shown = '';
  output.on('data', d => { shown += d; });
  const run = setup.main({ input, output, file });
  await new Promise(r => setTimeout(r, 20));
  input.write('libsql://db-me.turso.io\n');
  await new Promise(r => setTimeout(r, 20));
  input.write('TOKEN-VALUE-123\r');
  await run;
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { url: 'https://db-me.turso.io', token: 'TOKEN-VALUE-123' });
  assert.ok(!shown.includes('TOKEN-VALUE-123'));
  assert.ok(!fs.readdirSync(path.dirname(file)).some(n => n.endsWith('.tmp')));
  // overwriting keeps mode
  fs.chmodSync(file, 0o644);
  setup.writeConfig(file, { url: 'https://a-b.turso.io', token: 't' });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // a bad URL is rejected and nothing is written
  const f2 = path.join(tmp, 'setup2', 'turso.json');
  const i2 = new PassThrough(); const o2 = new PassThrough(); o2.resume();
  const r2 = setup.main({ input: i2, output: o2, file: f2, once: true });
  await new Promise(r => setTimeout(r, 20));
  i2.write('https://evil.com\n');
  await assert.rejects(r2, e => e.code === 'BAD_REQUEST');
  assert.ok(!fs.existsSync(f2));
  // piped input (not a terminal): both answers in one chunk work, next steps text is right
  const f3 = path.join(tmp, 'setup3', 'turso.json');
  const i3 = new PassThrough(); const o3 = new PassThrough(); let shown3 = ''; o3.on('data', d => { shown3 += d; });
  i3.end('libsql://db-me.turso.io\nPIPED-TOKEN-9\n');
  await setup.main({ input: i3, output: o3, file: f3 });
  assert.deepEqual(JSON.parse(fs.readFileSync(f3, 'utf8')), { url: 'https://db-me.turso.io', token: 'PIPED-TOKEN-9' });
  assert.ok(/Open Backup in the left list/.test(shown3) && !/Participants/.test(shown3) && !shown3.includes('PIPED-TOKEN-9'));
  // piped invalid URL and piped EOF both fail instead of looping
  const f4 = path.join(tmp, 'setup4', 'turso.json');
  const i4 = new PassThrough(); const o4 = new PassThrough(); o4.resume();
  i4.end('https://evil.com\nTOKEN\n');
  await assert.rejects(setup.main({ input: i4, output: o4, file: f4 }), e => e.code === 'BAD_REQUEST');
  const i5 = new PassThrough(); const o5 = new PassThrough(); o5.resume();
  i5.end('');
  await assert.rejects(setup.main({ input: i5, output: o5, file: f4 }), e => e.code === 'EOF');
  assert.ok(!fs.existsSync(f4));
});
test('setup-backup exits non-zero on invalid URL or EOF (real process, piped)', () => {
  const { spawnSync } = require('child_process');
  const f = path.join(tmp, 'setup5', 'turso.json');
  const env = { ...process.env, RTC_TURSO_FILE: f };
  const bad = spawnSync(process.execPath, [path.join(__dirname, 'setup-backup.js')], { input: 'https://evil.com\nTOK\n', env, encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  const eof = spawnSync(process.execPath, [path.join(__dirname, 'setup-backup.js')], { input: '', env, encoding: 'utf8' });
  assert.notEqual(eof.status, 0);
  const good = spawnSync(process.execPath, [path.join(__dirname, 'setup-backup.js')], { input: 'libsql://db-me.turso.io\nTOK-1\n', env, encoding: 'utf8' });
  assert.equal(good.status, 0, good.stderr);
  assert.ok(!good.stdout.includes('TOK-1'));
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n${e.stack}`); }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  if (failed) { console.log(`${failed} test(s) failed.`); process.exit(1); }
  console.log('All tests passed.');
})();
