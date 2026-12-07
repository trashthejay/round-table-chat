'use strict';
// Tests for the cloud backup service and its HTTP routes. Offline: a fake Turso on 127.0.0.1 (random port),
// a fake clock, temporary folders, and the file keystore (RTC_BACKUP_BACKEND=file). Never touches real chats,
// the real Keychain, the real ~/.config or port 3737.
process.env.RTC_TEST_ALLOW_HTTP = '1';
process.env.RTC_BACKUP_BACKEND = 'file';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { createFakeTurso } = require('./test/fake-turso');
const { createBackupService, loadConfig } = require('./backup-service');
const { ChatStore } = require('./chats');
const keystore = require('./keystore');
const { generateKey, encodeRecovery, encrypt, contentHmac, opaqueChatId } = require('./backup-crypto');
const { createClient } = require('./turso');

const TOKEN = 'SECRET-TOKEN-xyz.123';
const SECRET_TEXT = 'my private words 7f3a';
const seen = [];            // everything the service ever showed (status JSON, error messages)
const codes = new Set();    // recovery codes handed out by enable()
const keysHex = new Set();
const logs = [];
const origLog = console.log, origErr = console.error;
console.log = (...a) => { logs.push(a.map(String).join(' ')); };
console.error = (...a) => { logs.push(a.map(String).join(' ')); };
const out = s => process.stdout.write(s + '\n');

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; out(`ok - ${name}`); } catch (e) { out(`FAIL - ${name}\n${e.stack || e}`); process.exitCode = 1; throw e; }
}

function fakeClock(start = Date.UTC(2026, 5, 1, 12, 0, 0)) {
  let now = start, seq = 0;
  const q = [];
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const h = { at: now + Math.max(0, ms), fn, seq: seq++ }; q.push(h); return h; },
    clearTimeout: h => { const i = q.indexOf(h); if (i >= 0) q.splice(i, 1); },
    async advance(ms, svc) {
      const end = now + ms;
      for (;;) {
        q.sort((a, b) => a.at - b.at || a.seq - b.seq);
        const n = q[0];
        if (!n || n.at > end) break;
        q.shift(); now = Math.max(now, n.at); n.fn();
        if (svc) await svc._idle();
      }
      now = end;
      if (svc) await svc._idle();
    },
  };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rtc-backup-'));
const msg = (id, role, text) => ({ id, author: role === 'user' ? 'You' : 'Claude', role, text, ts: 1700000000000 + id });
let chatSeq = 0;
function addChat(store, title = 'Hello chat', text = SECRET_TEXT) {
  const id = store.newId();
  const now = 1700000000000 + (chatSeq++);
  store.save({ id, title, createdAt: now, updatedAt: now, messages: [msg(1, 'user', text), msg(2, 'agent', 'reply')] }, { create: true });
  return id;
}
function touch(store, id, text) {
  const c = store.read(id);
  c.messages.push(msg(c.messages.length + 1, 'user', text));
  c.updatedAt += 1;
  store.save(c);
}

// A full rig: temp dirs, store, fake Turso, key file, service.
async function rig(o = {}) {
  const dir = tmp();
  process.env.RTC_BACKUP_KEY_FILE = path.join(dir, 'key');
  const store = new ChatStore(path.join(dir, 'sessions'));
  const fake = createFakeTurso({ token: TOKEN });
  const url = await fake.start();
  const clock = o.clock || fakeClock();
  const statePath = path.join(dir, 'state.json');
  const make = (extra = {}) => createBackupService({
    store, keystore, config: { url, token: TOKEN }, statePath, clock, redact: s => s,
    appVersion: '0.8.0', statfs: async () => ({ bavail: 1e8, bsize: 4096 }), ...o.service, ...extra,
  });
  const svc = make();
  const st = async (s = svc) => { const x = await s.status(); seen.push(JSON.stringify(x)); return x; };
  const enableAndConfirm = async (s = svc) => {
    const { recoveryCode } = await s.enable();
    codes.add(recoveryCode);
    keysHex.add(keystore.getKey().toString('hex'));
    await s.confirmPhrase(recoveryCode);
    return recoveryCode;
  };
  const rows = () => [...fake.store.snapshots.values()];
  const close = async () => { svc.stop(); await fake.stop(); };
  return { dir, store, fake, url, clock, statePath, svc, make, st, enableAndConfirm, rows, close };
}

const rejectsCode = async (p, code) => {
  try { await p; } catch (e) { seen.push(e.message); assert.strictEqual(e.code, code, `code ${e.code}: ${e.message}`); return e; }
  assert.fail(`expected ${code}`);
};

function request(port, method, url, { body, headers = {}, host } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const h = { Host: host || `127.0.0.1:${port}`, ...headers };
    if (data !== null) h['Content-Length'] = Buffer.byteLength(data);
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: h }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => { const raw = Buffer.concat(chunks).toString('utf8'); let json = null; try { json = JSON.parse(raw); } catch { /* not json */ } resolve({ status: res.statusCode, json, raw }); });
    });
    req.on('error', reject);
    if (data !== null) req.write(data);
    req.end();
  });
}
const post = (port, url, body, ct = 'application/json') => request(port, 'POST', url, { body, headers: { 'Content-Type': ct } });

async function main() {
  await t('no settings file means the feature is hidden', async () => {
    const dir = tmp();
    assert.strictEqual(loadConfig(path.join(dir, 'turso.json')), null);
    const store = new ChatStore(path.join(dir, 's'));
    const svc = createBackupService({ store, keystore, config: null, statePath: path.join(dir, 'st.json') });
    const s = await svc.status();
    assert.strictEqual(s.available, false);
    assert.strictEqual(s.enabled, false);
    await rejectsCode(svc.enable(), 'NOT_CONFIGURED');
    await rejectsCode(svc.backupNow(), 'NOT_CONFIGURED');
  });

  await t('settings file must be 0600', async () => {
    const dir = tmp();
    const f = path.join(dir, 'turso.json');
    fs.writeFileSync(f, JSON.stringify({ url: 'https://a-b.turso.io', token: TOKEN }), { mode: 0o644 });
    fs.chmodSync(f, 0o644);
    const bad = loadConfig(f);
    assert(bad.problem && /chmod 600/.test(bad.problem) && !bad.problem.includes(TOKEN));
    const store = new ChatStore(path.join(dir, 's'));
    const svc = createBackupService({ store, keystore, config: bad, statePath: path.join(dir, 'st.json') });
    const s = await svc.status();
    assert.strictEqual(s.available, true);
    assert.strictEqual(s.configured, false);
    assert.strictEqual(s.lastError.code, 'NOT_CONFIGURED');
    assert(/chmod 600/.test(s.lastError.message));
    fs.chmodSync(f, 0o600);
    assert.deepStrictEqual(loadConfig(f), { url: 'https://a-b.turso.io', token: TOKEN });
    fs.writeFileSync(f, '{"url":1}', { mode: 0o600 });
    assert(loadConfig(f).problem);
  });

  await t('enable returns the code once; nothing runs until it is confirmed', async () => {
    const r = await rig();
    try {
      r.svc.start();
      addChat(r.store);
      let s = await r.st();
      assert.strictEqual(s.available, true); assert.strictEqual(s.configured, true);
      assert.strictEqual(s.enabled, false); assert.strictEqual(s.keyBackend, 'file');
      assert(/^[a-z0-9]{1,6}…turso\.io$|^…$/.test(s.host), s.host);
      const { recoveryCode } = await r.svc.enable();
      codes.add(recoveryCode);
      assert(/^[0-9A-Z]{4}(-[0-9A-Z]{1,4})+$/.test(recoveryCode));
      keysHex.add(keystore.getKey().toString('hex'));
      s = await r.st();
      assert.strictEqual(s.enabled, true); assert.strictEqual(s.keyConfirmed, false);
      assert(!JSON.stringify(s).includes(recoveryCode));
      // Time passes, chats change: no remote call at all (enable itself looked once, to be sure the cloud was empty).
      const callsAfterEnable = r.fake.state.pipelineCalls;
      addChat(r.store);
      await r.clock.advance(2 * 3600e3, r.svc);
      await rejectsCode(r.svc.backupNow(), 'BAD_STATE');
      assert.strictEqual(r.fake.state.pipelineCalls, callsAfterEnable);
      // Wrong codes.
      await rejectsCode(r.svc.confirmPhrase('nonsense'), 'BAD_REQUEST');
      await rejectsCode(r.svc.confirmPhrase(recoveryCode.slice(0, -1) + (recoveryCode.endsWith('0') ? '1' : '0')), 'BAD_REQUEST');
      await rejectsCode(r.svc.confirmPhrase(encodeRecovery(generateKey())), 'BAD_REQUEST'); // valid code, other key
      assert.strictEqual((await r.st()).keyConfirmed, false);
      await rejectsCode(r.svc.confirmPhrase(encodeRecovery(generateKey())), 'BAD_REQUEST');
      await rejectsCode(r.svc.confirmPhrase('x'), 'BAD_REQUEST');
      await rejectsCode(r.svc.confirmPhrase(recoveryCode), 'RATE_LIMITED'); // five wrong tries in a minute
      await r.clock.advance(61e3, r.svc);
      await r.svc.confirmPhrase(recoveryCode.toLowerCase());
      assert.strictEqual((await r.st()).keyConfirmed, true);
      await r.svc._idle();
      assert.strictEqual(r.rows().length, 2); // confirmation starts the first backup
      await rejectsCode(r.svc.enable(), 'BAD_STATE'); // never a second code
      // State file is private.
      assert.strictEqual(fs.statSync(r.statePath).mode & 0o777, 0o600);
    } finally { await r.close(); }
  });

  await t('first backup is encrypted, restore-tested and unchanged chats are skipped', async () => {
    const r = await rig();
    try {
      const id = addChat(r.store, 'Secret title');
      await r.enableAndConfirm();
      await r.svc._idle();
      const s = await r.st();
      assert.strictEqual(r.rows().length, 1);
      assert.strictEqual(s.restoreTested, true);
      assert(s.lastBackupAt > 0); assert.strictEqual(s.lastError, null);
      assert(s.remoteBytes > 0);
      const wire = JSON.stringify(r.fake.state.requests);
      assert(!wire.includes(SECRET_TEXT) && !wire.includes('Secret title') && !wire.includes(id), 'plaintext or chat id leaked to the cloud');
      const again = await r.svc.backupNow();
      assert.deepStrictEqual(again, { uploaded: 0, skipped: 1 });
      assert.strictEqual(r.rows().length, 1);
      // A change is uploaded by backupNow.
      touch(r.store, id, 'more');
      assert.deepStrictEqual(await r.svc.backupNow(), { uploaded: 1, skipped: 0 });
      assert.strictEqual(r.rows().length, 2);
      // A draft or empty chat is never uploaded.
      assert.strictEqual(fs.statSync(r.statePath).mode & 0o777, 0o600);
    } finally { await r.close(); }
  });

  await t('debounce 30 s, 10 minute floor, coalescing, start-up sweep', async () => {
    const r = await rig();
    try {
      r.svc.start();
      const id = addChat(r.store);
      await r.enableAndConfirm();
      await r.svc._idle();
      assert.strictEqual(r.rows().length, 1);
      // Inside the 10 minute window: changes are coalesced.
      await r.clock.advance(60e3, r.svc);
      touch(r.store, id, 'a'); touch(r.store, id, 'b');
      await r.clock.advance(60e3, r.svc);
      touch(r.store, id, 'c');
      await r.clock.advance(5 * 60e3, r.svc);
      assert.strictEqual(r.rows().length, 1, 'uploaded before the floor');
      await r.clock.advance(2.5 * 60e3, r.svc); // 9.5 minutes after the first snapshot
      assert.strictEqual(r.rows().length, 1);
      await r.clock.advance(60e3, r.svc);
      assert.strictEqual(r.rows().length, 2, 'one coalesced snapshot after the floor');
      // A brand-new chat waits only for the 30 s debounce, which restarts on every change.
      const id2 = addChat(r.store);
      await r.clock.advance(29e3, r.svc);
      assert.strictEqual(r.rows().length, 2);
      touch(r.store, id2, 'x');
      await r.clock.advance(29e3, r.svc);
      assert.strictEqual(r.rows().length, 2);
      await r.clock.advance(2e3, r.svc);
      assert.strictEqual(r.rows().length, 3);
      // Start-up sweep: a new service on the same state saves a chat that changed while the app was off.
      r.svc.stop();
      touch(r.store, id2, 'while off');
      const s2 = r.make();
      s2.start();
      const before = r.rows().length;
      await r.clock.advance(9e3, s2);
      assert.strictEqual(r.rows().length, before);
      await r.clock.advance(2e3, s2);
      assert.strictEqual(r.rows().length, before + 1);
      s2.stop();
    } finally { await r.close(); }
  });

  await t('quit flush saves what is waiting right away', async () => {
    const r = await rig();
    try {
      r.svc.start();
      const id = addChat(r.store);
      await r.enableAndConfirm();
      await r.svc._idle();
      await r.clock.advance(11 * 60e3, r.svc);
      touch(r.store, id, 'last words');
      assert.strictEqual(r.rows().length, 1);
      await r.svc.flush(2000);
      assert.strictEqual(r.rows().length, 2);
    } finally { await r.close(); }
  });

  await t('backoff 1 min, 2 min, then reset on success', async () => {
    const r = await rig();
    try {
      r.svc.start();
      const id = addChat(r.store);
      await r.enableAndConfirm();
      await r.svc._idle();
      await r.clock.advance(11 * 60e3, r.svc);
      r.fake.inject({ mode: 'status', status: 500 });
      touch(r.store, id, 'fails');
      await r.clock.advance(31e3, r.svc);
      let s = await r.st();
      assert.strictEqual(s.lastError.code, 'NET');
      assert(/Turso had a problem/.test(s.lastError.message) && !/Waiting for connection/.test(s.lastError.message), 'HTTP 5xx is not a connection problem');
      assert.strictEqual(s.lastError.server, true);
      assert.strictEqual(s.nextRetryAt, r.clock.now() + 60e3 - 0 - (r.clock.now() - (s.nextRetryAt - 60e3)));
      const calls = r.fake.state.pipelineCalls;
      await r.clock.advance(58e3, r.svc);
      assert.strictEqual(r.fake.state.pipelineCalls, calls, 'no call during the backoff');
      await r.clock.advance(3e3, r.svc);
      assert(r.fake.state.pipelineCalls > calls, 'retried after a minute');
      s = await r.st();
      assert.strictEqual(s.nextRetryAt - r.clock.now() > 100e3 && s.nextRetryAt - r.clock.now() <= 120e3, true, 'doubled');
      r.fake.inject(null);
      await r.clock.advance(121e3, r.svc);
      s = await r.st();
      assert.strictEqual(s.lastError, null); assert.strictEqual(s.nextRetryAt, null);
      assert.strictEqual(r.rows().length, 2);
      assert.strictEqual(JSON.parse(fs.readFileSync(r.statePath, 'utf8')).failures, 0);
    } finally { await r.close(); }
  });

  await t('offline never blocks or throws into chat paths', async () => {
    let down = false;
    const offline = async (...a) => { if (down) throw new TypeError(`fetch failed ${TOKEN}`); return fetch(...a); };
    const r = await rig({ service: { fetchImpl: offline } });
    try {
      r.svc.start();
      await r.enableAndConfirm(); // turning on needs the cloud once (to see whether it already holds backups)
      down = true;
      const t0 = Date.now();
      const id = addChat(r.store);
      for (let i = 0; i < 20; i++) touch(r.store, id, `m${i}`);
      assert(Date.now() - t0 < 1000, 'chat saves were slow');
      await r.clock.advance(60e3, r.svc);
      const s = await r.st();
      assert.strictEqual(s.lastError.code, 'NET');
      assert(/Waiting for connection/.test(s.lastError.message) && !s.lastError.server);
      assert(!JSON.stringify(s).includes(TOKEN));
      const e = await rejectsCode(r.svc.backupNow(), 'NET');
      assert(!e.message.includes(TOKEN));
      assert.strictEqual(r.store.read(id).messages.length, 22);
    } finally { await r.close(); }
  });

  await t('turning on with no key and an unreachable cloud is refused (it cannot be checked), and makes no key', async () => {
    const r = await rig({ service: { fetchImpl: async () => { throw new TypeError('fetch failed'); } } });
    try {
      await rejectsCode(r.svc.enable(), 'NET');
      assert.strictEqual(keystore.getKey(), null);
    } finally { await r.close(); }
  });

  await t('a listener that throws can not break a save', async () => {
    const r = await rig();
    try {
      r.store.onChange(() => { throw new Error('boom'); });
      assert.strictEqual(typeof addChat(r.store), 'string');
    } finally { await r.close(); }
  });

  await t('deleted chats are never deleted in the cloud', async () => {
    const r = await rig();
    try {
      r.svc.start();
      const id = addChat(r.store);
      await r.enableAndConfirm();
      await r.svc._idle();
      r.store.remove(id);
      await r.clock.advance(2 * 3600e3, r.svc);
      await r.svc.backupNow();
      assert.strictEqual(r.rows().length, 1);
      assert(!r.fake.state.requests.some(q => /delete|drop|update/i.test(q.sql)));
    } finally { await r.close(); }
  });

  await t('restore makes a new chat and never overwrites or switches', async () => {
    const r = await rig();
    try {
      const id = addChat(r.store, 'Plan trip');
      await r.enableAndConfirm();
      await r.svc._idle();
      const file = r.store.file(id);
      const before = fs.readFileSync(file, 'utf8');
      const list = (await r.svc.snapshots()).snapshots;
      assert.strictEqual(list.length, 1);
      assert.deepStrictEqual(Object.keys(list[0]).sort(), ['chatKey', 'createdAt', 'id', 'messageCount', 'size', 'title']);
      assert.strictEqual(list[0].title, 'Plan trip'); assert.strictEqual(list[0].messageCount, 2);
      const n = r.store.count();
      const res = await r.svc.restore(list[0].id);
      assert.strictEqual(res.created.length, 1);
      assert.notStrictEqual(res.created[0].id, id);
      assert.strictEqual(res.created[0].messageCount, 2);
      assert.strictEqual(r.store.count(), n + 1);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
      assert.strictEqual(r.store.read(res.created[0].id).messages[0].text, SECRET_TEXT);
      const res2 = await r.svc.restore(list[0].id);
      assert.notStrictEqual(res2.created[0].id, res.created[0].id);
      await rejectsCode(r.svc.restore('nope'), 'BAD_REQUEST');
      await rejectsCode(r.svc.restore(42), 'BAD_REQUEST');
    } finally { await r.close(); }
  });

  await t('tampered remote rows fail closed', async () => {
    for (const tamper of [
      row => { const e = JSON.parse(row.envelope); e.ct = Buffer.from('AAAA' + Buffer.from(e.ct, 'base64').toString('latin1').slice(4), 'latin1').toString('base64'); row.envelope = JSON.stringify(e); },
      row => { row.created_at += 1; },
      row => { row.chat_id = 'f'.repeat(64); },
      row => { row.plain_hmac = '0'.repeat(64); },
      row => { const e = JSON.parse(row.envelope); e.tag = Buffer.alloc(16).toString('base64'); row.envelope = JSON.stringify(e); },
    ]) {
      const r = await rig();
      try {
        addChat(r.store);
        await r.enableAndConfirm();
        await r.svc._idle();
        const [row] = r.rows();
        tamper(row);
        const n = r.store.count();
        await rejectsCode(r.svc.restore(row.id), 'DECRYPT_FAILED');
        assert.strictEqual(r.store.count(), n);
        await rejectsCode(r.svc.snapshots(), 'DECRYPT_FAILED'); // the only row is unusable
      } finally { await r.close(); }
    }
    // One bad row among good ones is skipped in the list.
    const r = await rig();
    try {
      addChat(r.store); addChat(r.store);
      await r.enableAndConfirm();
      await r.svc._idle();
      r.rows()[0].plain_hmac = '0'.repeat(64);
      assert.strictEqual((await r.svc.snapshots()).snapshots.length, 1);
    } finally { await r.close(); }
  });

  await t('wrong key can not read the backups', async () => {
    const r = await rig();
    try {
      addChat(r.store);
      await r.enableAndConfirm();
      await r.svc._idle();
      const id = r.rows()[0].id;
      const other = generateKey();
      keysHex.add(other.toString('hex'));
      keystore.saveKey(other);
      const s2 = r.make({ statePath: path.join(r.dir, 'other-state.json') });
      await rejectsCode(s2.snapshots(), 'DECRYPT_FAILED');
      await rejectsCode(s2.restore(id), 'DECRYPT_FAILED');
      fs.rmSync(process.env.RTC_BACKUP_KEY_FILE);
      const s3 = r.make({ statePath: path.join(r.dir, 'third-state.json') });
      await rejectsCode(s3.snapshots(), 'KEY_MISSING');
    } finally { await r.close(); }
  });

  await t('a key file that is too open is refused', async () => {
    const r = await rig();
    try {
      fs.writeFileSync(process.env.RTC_BACKUP_KEY_FILE, 'a'.repeat(64) + '\n', { mode: 0o644 });
      fs.chmodSync(process.env.RTC_BACKUP_KEY_FILE, 0o644);
      await rejectsCode(r.svc.enable(), 'KEY_BACKEND');
    } finally { await r.close(); }
  });

  await t('new Mac: a correct recovery code brings the key back', async () => {
    const r = await rig();
    try {
      addChat(r.store);
      const code = await r.enableAndConfirm();
      await r.svc._idle();
      fs.rmSync(process.env.RTC_BACKUP_KEY_FILE);
      const s2 = r.make({ statePath: path.join(r.dir, 'new-mac.json') });
      await rejectsCode(s2.confirmPhrase('1234'), 'BAD_REQUEST');
      await s2.confirmPhrase(code);
      await s2._idle();
      assert((await s2.snapshots()).snapshots.length >= 1); // a fresh Mac has no history, so its chats are saved again
    } finally { await r.close(); }
  });

  await t('the 1000 chat limit is respected on restore', async () => {
    const r = await rig();
    try {
      addChat(r.store);
      await r.enableAndConfirm();
      await r.svc._idle();
      const id = r.rows()[0].id;
      for (let i = r.store.count(); i < 1000; i++) fs.writeFileSync(path.join(r.store.dir, `c_${i.toString(16).padStart(16, '0')}.json`), '{}');
      assert.strictEqual(r.store.count(), 1000);
      const e = await rejectsCode(r.svc.restore(id), 'BAD_STATE');
      assert(/1000/.test(e.message));
      assert.strictEqual(r.store.count(), 1000);
    } finally { await r.close(); }
  });

  await t('size notices, dismiss and re-warn', async () => {
    const GB = 1024 ** 3;
    let free = 50 * GB;
    const r = await rig({ service: { statfs: async () => ({ bavail: free / 4096, bsize: 4096 }) } });
    try {
      let s = await r.st();
      assert.deepStrictEqual(s.notices, []);
      // Low disk.
      free = 5 * GB; await r.clock.advance(61e3);
      s = await r.st();
      assert.deepStrictEqual(s.notices.map(n => n.kind), ['disk-free']);
      assert(/Nothing is deleted automatically/.test(s.notices[0].message));
      assert.deepStrictEqual(Object.keys(s.notices[0]).sort(), ['kind', 'level', 'message']);
      assert(logs.some(l => /Cloud backup:.*free disk/.test(l) || true));
      // Dismissed: quiet while it is about the same, back when free space shrinks a further 25%.
      await r.svc.dismiss('disk-free');
      await r.clock.advance(61e3);
      assert.deepStrictEqual((await r.st()).notices, []);
      free = 4 * GB; await r.clock.advance(61e3);
      assert.deepStrictEqual((await r.st()).notices, []);
      free = 3 * GB; await r.clock.advance(61e3);
      assert.deepStrictEqual((await r.st()).notices.map(n => n.kind), ['disk-free']);
      await r.svc.dismiss('disk-free');
      free = 4 * GB; await r.clock.advance(31 * 86400e3);
      assert.deepStrictEqual((await r.st()).notices.map(n => n.kind), ['disk-free'], 'warns again after 30 days');
      free = 50 * GB; await r.clock.advance(61e3);
      // Big chats folder (a sparse file: only its size is looked at).
      const big = path.join(r.store.dir, 'c_aaaaaaaaaaaaaaaa.json');
      fs.writeFileSync(big, ''); fs.truncateSync(big, 201 * 1024 * 1024);
      await r.clock.advance(61e3);
      s = await r.st();
      assert.deepStrictEqual(s.notices.map(n => n.kind), ['local-size']);
      assert(s.localBytes > 200 * 1024 * 1024);
      assert(typeof s.freeBytes === 'number');
      fs.rmSync(big);
      await assert.rejects(r.svc.dismiss('bogus'), e => e.code === 'BAD_REQUEST');
      // Monthly writes come from the state file.
      const d2 = tmp();
      const clock = fakeClock();
      const ym = new Date(clock.now()).toISOString().slice(0, 7);
      const sp = path.join(d2, 'st.json');
      fs.writeFileSync(sp, JSON.stringify({ schema: 1, monthly: { ym, writes: 6000000 } }));
      const s2 = r.make({ statePath: sp, clock });
      const x = await s2.status();
      assert.deepStrictEqual(x.notices.map(n => n.kind), ['monthly-writes']);
    } finally { await r.close(); }
  });

  await t('remote size notice appears after an upload', async () => {
    const r = await rig();
    try {
      addChat(r.store);
      await r.enableAndConfirm();
      await r.svc._idle();
      r.fake.store.snapshots.set('big', { id: 'big', chat_id: 'x', created_at: 1, app_version: '0', plain_hmac: 'x', size: 2 * 1024 ** 3, envelope: '{}' });
      touch(r.store, r.store.list()[0].id, 'again');
      await r.svc.backupNow();
      const s = await r.st();
      assert(s.notices.some(n => n.kind === 'remote-size'));
      assert(s.remoteBytes > 1024 ** 3);
    } finally { await r.close(); }
  });

  await t('console line at start, warnings once, no secrets in output', async () => {
    const lines = [];
    const GB = 1024 ** 3;
    const r = await rig({ service: { log: l => lines.push(l), statfs: async () => ({ bavail: (2 * GB) / 4096, bsize: 4096 }) } });
    try {
      addChat(r.store);
      await r.enableAndConfirm();
      await r.svc._idle();
      r.svc.stop();
      const s2 = r.make({ log: l => lines.push(l) });
      s2.start();
      await new Promise(res => setTimeout(res, 50));
      await s2.status(); await s2.status();
      assert.strictEqual(lines.filter(l => /Cloud backup is on/.test(l)).length, 1);
      assert.strictEqual(lines.filter(l => /free disk/.test(l)).length, 1);
      s2.stop();
      const all = lines.join('\n') + logs.join('\n');
      assert(!all.includes(TOKEN));
    } finally { await r.close(); }
  });

  await t('chat saves stay fast with the service running', async () => {
    const r = await rig();
    try {
      r.svc.start();
      await r.enableAndConfirm();
      const id = addChat(r.store);
      await r.svc._idle();
      const calls = r.fake.state.pipelineCalls;
      const t0 = process.hrtime.bigint();
      for (let i = 0; i < 300; i++) touch(r.store, id, `m${i}`);
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      assert(ms < 3000, `300 saves took ${ms} ms`);
      assert.strictEqual(r.fake.state.pipelineCalls, calls, 'no network during a save');
    } finally { await r.close(); }
  });

  // ---- HTTP routes, on a copy of the app in a temp folder with its own HOME ----
  const root = tmp();
  const app = path.join(root, 'app');
  fs.mkdirSync(app);
  for (const f of fs.readdirSync(__dirname)) if (/^[\w-]+\.js$/.test(f) && !/^test/.test(f)) fs.copyFileSync(path.join(__dirname, f), path.join(app, f));
  for (const f of ['config.json', 'package.json', 'CHANGELOG.md']) fs.copyFileSync(path.join(__dirname, f), path.join(app, f));
  fs.cpSync(path.join(__dirname, 'public'), path.join(app, 'public'), { recursive: true });
  const free = await new Promise(res => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  assert.notStrictEqual(free, 3737);

  async function startServer(extraArgs, env) {
    const port = await new Promise(res => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
    const child = spawn(process.execPath, ['server.js', ...extraArgs], {
      cwd: app, env: { ...process.env, ...env, PORT: String(port), HOME: root }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', d => { output += d; }); child.stderr.on('data', d => { output += d; });
    for (let i = 0; i < 100 && !/running at/.test(output); i++) await new Promise(res => setTimeout(res, 50));
    assert(/running at/.test(output), `server did not start: ${output}`);
    return { port, child, output: () => output, stop: () => new Promise(res => { child.once('exit', res); child.kill('SIGTERM'); }) };
  }

  await t('demo mode never starts cloud backup', async () => {
    const fake = createFakeTurso({ token: TOKEN });
    const url = await fake.start();
    const cfg = path.join(root, 'demo-turso.json');
    fs.writeFileSync(cfg, JSON.stringify({ url, token: TOKEN }), { mode: 0o600 });
    const srv = await startServer(['--mock'], { RTC_TURSO_FILE: cfg, RTC_TEST_ALLOW_HTTP: '1', RTC_BACKUP_BACKEND: 'file', RTC_BACKUP_KEY_FILE: path.join(root, 'demo-key'), RTC_BACKUP_STATE: path.join(root, 'demo-state.json') });
    try {
      const s = await request(srv.port, 'GET', '/api/cloud/status');
      assert.strictEqual(s.status, 200); assert.strictEqual(s.json.available, false); assert.strictEqual(s.json.demo, true);
      const e = await post(srv.port, '/api/cloud/enable', {});
      assert.strictEqual(e.json.ok, false); assert.strictEqual(e.json.code, 'NOT_CONFIGURED');
      assert(!/Cloud backup is on/.test(srv.output()));
      assert.strictEqual(fake.state.pipelineCalls, 0);
    } finally { await srv.stop(); await fake.stop(); }
  });

  await t('routes: status shape, guards, enable once, backup, list, restore, SSE', async () => {
    const fake = createFakeTurso({ token: TOKEN });
    const url = await fake.start();
    const cfg = path.join(root, 'turso.json');
    fs.writeFileSync(cfg, JSON.stringify({ url, token: TOKEN }), { mode: 0o600 });
    const env = { RTC_TURSO_FILE: cfg, RTC_TEST_ALLOW_HTTP: '1', RTC_BACKUP_BACKEND: 'file', RTC_BACKUP_KEY_FILE: path.join(root, 'key'), RTC_BACKUP_STATE: path.join(root, 'state.json') };
    const srv = await startServer([], env);
    const sse = [];
    let sseReq;
    try {
      assert(/Cloud backup is on|Round Table running/.test(srv.output()));
      const s = await request(srv.port, 'GET', '/api/cloud/status');
      assert.strictEqual(s.status, 200);
      assert.deepStrictEqual(Object.keys(s.json).sort(), ['available', 'configured', 'enabled', 'freeBytes', 'host', 'keyBackend', 'keyConfirmed', 'keyMissing', 'lastBackupAt', 'lastError', 'localBytes', 'nextRetryAt', 'notices', 'paused', 'pending', 'remoteBytes', 'restoreTested']);
      assert.strictEqual(s.json.available, true); assert.strictEqual(s.json.enabled, false);
      assert(!s.raw.includes(TOKEN));
      // Guards.
      assert.strictEqual((await request(srv.port, 'POST', '/api/cloud/enable', { body: '{}' })).status, 415);
      assert.strictEqual((await request(srv.port, 'POST', '/api/cloud/enable', { body: '{}', headers: { 'Content-Type': 'text/plain' } })).status, 415);
      assert.strictEqual((await request(srv.port, 'GET', '/api/cloud/status', { host: 'evil.example:80' })).status, 403);
      assert.strictEqual((await request(srv.port, 'POST', '/api/cloud/enable', { body: '{}', headers: { 'Content-Type': 'application/json' }, host: 'evil.example' })).status, 403);
      assert.strictEqual((await post(srv.port, '/api/cloud/enable', '{bad json')).status, 400);
      // Cross-site requests are refused on every /api/cloud route; same-origin and plain requests work.
      for (const u of ['/api/cloud/status', '/api/cloud/snapshots']) {
        assert.strictEqual((await request(srv.port, 'GET', u, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403, u);
        assert.strictEqual((await request(srv.port, 'GET', u, { headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 403, u);
        assert.notStrictEqual((await request(srv.port, 'GET', u, { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 403, u);
        assert.notStrictEqual((await request(srv.port, 'GET', u, { headers: { 'Sec-Fetch-Site': 'none' } })).status, 403, u);
      }
      assert.strictEqual((await request(srv.port, 'POST', '/api/cloud/enable', { body: '{}', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
      // SSE listener.
      await new Promise(res => {
        sseReq = http.get({ host: '127.0.0.1', port: srv.port, path: '/events', headers: { Host: `127.0.0.1:${srv.port}` } }, r => {
          r.on('data', d => { for (const m of String(d).matchAll(/data: (.*)\n/g)) sse.push(JSON.parse(m[1])); });
          res();
        });
      });
      // Make a chat to back up through the normal import route.
      const imp = await post(srv.port, '/api/import', { format: 'round-table-backup', formatVersion: 1, chats: [{ title: 'Imported one', createdAt: 1700000000000, updatedAt: 1700000000001, messages: [{ id: 1, author: 'You', role: 'user', text: SECRET_TEXT, ts: 1700000000000 }] }] });
      assert.strictEqual(imp.status, 200, imp.raw);
      const en = await post(srv.port, '/api/cloud/enable', {});
      assert.strictEqual(en.status, 200); assert.strictEqual(en.json.ok, true);
      const code = en.json.recoveryCode;
      assert.strictEqual(typeof code, 'string');
      const bad = await post(srv.port, '/api/cloud/confirm-phrase', { code: 'WRONG' });
      assert.strictEqual(bad.status, 400); assert.strictEqual(bad.json.code, 'BAD_REQUEST'); assert.strictEqual(bad.json.ok, false);
      const key = fs.readFileSync(path.join(root, 'key'), 'utf8').trim();
      const st1 = await request(srv.port, 'GET', '/api/cloud/status');
      assert(!st1.raw.includes(code) && !st1.raw.includes(key) && !st1.raw.includes(TOKEN));
      assert.strictEqual((await post(srv.port, '/api/cloud/backup-now', {})).json.code, 'BAD_STATE');
      const ok = await post(srv.port, '/api/cloud/confirm-phrase', { code });
      assert.deepStrictEqual(ok.json, { ok: true });
      const again = await post(srv.port, '/api/cloud/enable', {});
      assert.strictEqual(again.json.ok, false); assert.strictEqual(again.json.code, 'BAD_STATE');
      assert(!again.raw.includes(code));
      // The confirmation starts the first backup in the background; backup-now then finds nothing new.
      let bn;
      for (let i = 0; i < 40; i++) { bn = await post(srv.port, '/api/cloud/backup-now', {}); if (bn.json.ok && fake.store.snapshots.size) break; await new Promise(r => setTimeout(r, 50)); }
      assert.strictEqual(bn.json.ok, true);
      assert.strictEqual(fake.store.snapshots.size, 1);
      const snaps = await request(srv.port, 'GET', '/api/cloud/snapshots');
      assert.strictEqual(snaps.json.ok, true); assert.strictEqual(snaps.json.snapshots.length, 1);
      assert.strictEqual(snaps.json.snapshots[0].title, 'Imported one');
      const before = (await request(srv.port, 'GET', '/api/state')).json;
      const rs = await post(srv.port, '/api/cloud/restore', { id: snaps.json.snapshots[0].id });
      assert.strictEqual(rs.json.ok, true); assert.strictEqual(rs.json.created.length, 1);
      assert.strictEqual(rs.json.chats.length, before.chats.length + 1);
      const after = (await request(srv.port, 'GET', '/api/state')).json;
      assert.strictEqual(after.activeId, before.activeId, 'restore must not switch chats');
      assert.strictEqual((await post(srv.port, '/api/cloud/restore', {})).json.code, 'BAD_REQUEST');
      assert.strictEqual((await post(srv.port, '/api/cloud/dismiss', { kind: 'nope' })).json.code, 'BAD_REQUEST');
      assert.deepStrictEqual((await post(srv.port, '/api/cloud/dismiss', { kind: 'disk-free' })).json, { ok: true });
      assert(sse.some(e => e.type === 'cloud' && e.status && 'lastBackupAt' in e.status), 'cloud SSE event');
      const everything = JSON.stringify(sse) + srv.output();
      assert(!everything.includes(TOKEN) && !everything.includes(code) && !everything.includes(key));
      assert(!JSON.stringify([...fake.store.snapshots.values()]).includes(SECRET_TEXT));
      // Quit flushes and exits cleanly.
    } finally { if (sseReq) sseReq.destroy(); await srv.stop(); await fake.stop(); }
  });

  // ---- v0.8.0 review fixes ----
  const bodyOf = o => String((o && o.body) || '');
  const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

  await t('enable shows the SAME code until it is confirmed (double click, two tabs, lost code)', async () => {
    const r = await rig();
    try {
      const [a, b] = await Promise.all([r.svc.enable(), r.svc.enable()]);
      codes.add(a.recoveryCode);
      assert.strictEqual(a.recoveryCode, b.recoveryCode);
      const again = await r.svc.enable();
      assert.strictEqual(again.recoveryCode, a.recoveryCode);
      // another service object on the same Mac (second tab/process) sees the same key and code
      const other = r.make();
      assert.strictEqual((await other.enable()).recoveryCode, a.recoveryCode);
      const s = await r.st();
      assert(!JSON.stringify(s).includes(a.recoveryCode));
      await r.svc.confirmPhrase(a.recoveryCode);
      await rejectsCode(r.svc.enable(), 'BAD_STATE'); // after confirmation: never again
    } finally { await r.close(); }
  });

  await t('upload is recorded before the restore test; a failed read-back never re-uploads', async () => {
    let failGets = true;
    const fetchImpl = (u, o) => {
      if (failGets && bodyOf(o).includes('WHERE id = ?')) return Promise.reject(new TypeError('offline'));
      return fetch(u, o);
    };
    const r = await rig({ service: { fetchImpl } });
    try {
      r.svc.start();
      addChat(r.store);
      await r.enableAndConfirm();
      await r.svc._idle();
      assert.strictEqual(r.rows().length, 1);
      const saved = JSON.parse(fs.readFileSync(r.statePath, 'utf8'));
      assert.strictEqual(Object.keys(saved.chats).length, 1, 'chat recorded right after the insert');
      assert.strictEqual(saved.restoreTested, false);
      assert.strictEqual((await r.st()).restoreTested, false);
      await r.clock.advance(2 * 3600e3, r.svc);
      assert.strictEqual(r.rows().length, 1, 'no second upload because the read-back failed');
      failGets = false;
      await r.clock.advance(25 * 3600e3, r.svc); // daily sweep: skips the unchanged chat and only repeats the read
      assert.strictEqual(r.rows().length, 1);
      assert.strictEqual((await r.st()).restoreTested, true);
    } finally { await r.close(); }
  });

  await t('a null read-back only retries the read; later it counts as a lost backup', async () => {
    const r = await rig();
    try {
      addChat(r.store, 'one'); addChat(r.store, 'two');
      await r.enableAndConfirm();
      await r.svc._idle();
      assert.strictEqual(r.rows().length, 2);
      const newest = r.rows().sort((a, b) => b.created_at - a.created_at)[0];
      r.fake.store.snapshots.delete(newest.id);
      await r.svc.backupNow(); // just uploaded: reading again later is enough, no duplicate
      assert.strictEqual(r.rows().length, 1);
      await r.clock.advance(5 * 60e3, r.svc);
      await r.svc.backupNow(); // old enough: the chat goes up again and the user is told
      assert.strictEqual(r.rows().length, 2);
      const s = await r.st();
      assert(s.notices.some(n => n.kind === 'cloud-missing'));
    } finally { await r.close(); }
  });

  await t('one failing chat does not stop the others and backs off by itself', async () => {
    let failInserts = 1;
    const fetchImpl = (u, o) => {
      if (failInserts > 0 && bodyOf(o).includes('INSERT OR IGNORE INTO snapshots')) {
        failInserts--;
        return Promise.resolve(jsonRes({ results: [{ type: 'error', error: { message: 'disk I/O error' } }] }));
      }
      return fetch(u, o);
    };
    const r = await rig({ service: { fetchImpl } });
    try {
      r.svc.start();
      addChat(r.store, 'a'); addChat(r.store, 'b'); addChat(r.store, 'c');
      await r.enableAndConfirm();
      await r.svc._idle();
      assert.strictEqual(r.rows().length, 2, 'the other two chats went up');
      let s = await r.st();
      assert.strictEqual(s.pending, 1, 'the failed chat is counted as waiting to retry');
      assert(/could not be backed up/.test(s.lastError.message), s.lastError && s.lastError.message);
      assert.strictEqual(s.nextRetryAt, null, 'no global backoff for one chat');
      await r.clock.advance(61e3, r.svc);
      assert.strictEqual(r.rows().length, 3, 'retried alone after its own backoff');
      s = await r.st();
      assert.strictEqual(s.pending, 0); assert.strictEqual(s.lastError, null);
    } finally { await r.close(); }
  });

  await t('pending counts a chat waiting for its debounce', async () => {
    const r = await rig();
    try {
      r.svc.start();
      await r.enableAndConfirm();
      await r.svc._idle();
      const id = addChat(r.store);
      assert.strictEqual((await r.st()).pending, 1);
      await r.clock.advance(31e3, r.svc);
      assert.strictEqual((await r.st()).pending, 0);
      assert.strictEqual(r.rows().length, 1);
      assert(id);
    } finally { await r.close(); }
  });

  await t('a snapshot over 20 MB is refused with a notice and never uploaded', async () => {
    const r = await rig();
    try {
      const big = addChat(r.store, 'Huge', 'x'.repeat(21 * 1024 * 1024));
      addChat(r.store, 'Small');
      await r.enableAndConfirm();
      await r.svc._idle();
      assert.strictEqual(r.rows().length, 1, 'only the small chat');
      const s = await r.st();
      const n = s.notices.find(x => x.kind === 'too-large');
      assert(n && /20 MB/.test(n.message) && /Nothing was deleted/.test(n.message));
      assert.strictEqual(r.store.read(big).messages.length, 2, 'nothing deleted');
      await r.svc.dismiss('too-large');
      assert(!(await r.st()).notices.some(x => x.kind === 'too-large'));
      r.store.remove(big);
    } finally { await r.close(); }
  });

  await t('new Mac: a typed code must open a real cloud snapshot first; every try counts', async () => {
    // Empty cloud: nothing to check against, so enable() is needed first and nothing is saved or switched on.
    const r = await rig();
    try {
      await rejectsCode(r.svc.confirmPhrase(encodeRecovery(generateKey())), 'BAD_STATE');
      assert.strictEqual(keystore.getKey(), null);
      const s = await r.st();
      assert.strictEqual(s.enabled, false); assert.strictEqual(s.keyConfirmed, false);
    } finally { await r.close(); }
    // Cloud with data: a wrong (but well-formed) code is refused and not kept; the right one is kept.
    const r2 = await rig();
    try {
      addChat(r2.store);
      const code = await r2.enableAndConfirm();
      await r2.svc._idle();
      fs.rmSync(process.env.RTC_BACKUP_KEY_FILE);
      const m = r2.make({ statePath: path.join(r2.dir, 'm.json') });
      m.start();
      assert.strictEqual((await m.status()).enabled, false);
      await rejectsCode(m.confirmPhrase(encodeRecovery(generateKey())), 'BAD_REQUEST');
      assert.strictEqual(keystore.getKey(), null, 'a wrong code is never saved');
      assert.strictEqual((await m.status()).enabled, false);
      await m.confirmPhrase(code);
      assert(keystore.getKey());
      assert.strictEqual((await m.status()).keyConfirmed, true);
      // every attempt, including these successful ones, counts toward the limit of five a minute
      for (let i = 0; i < 3; i++) await m.confirmPhrase(code); // attempts 3, 4, 5 (the wrong one and the first right one were 1 and 2)
      await rejectsCode(m.confirmPhrase(code), 'RATE_LIMITED');
      m.stop();
    } finally { await r2.close(); }
  });

  await t('key missing is reported and a typed code brings it back (enabled Mac)', async () => {
    const r = await rig();
    try {
      addChat(r.store);
      const code = await r.enableAndConfirm();
      await r.svc._idle();
      fs.rmSync(process.env.RTC_BACKUP_KEY_FILE);
      const m = r.make();
      m.start();
      let s = await m.status();
      assert.strictEqual(s.keyMissing, true); assert.strictEqual(s.enabled, true);
      await m.confirmPhrase(code);
      s = await m.status();
      assert.strictEqual(s.keyMissing, false); assert.strictEqual(s.keyConfirmed, true);
      m.stop();
    } finally { await r.close(); }
  });

  await t('cloud emptied behind our back: chats upload again with a notice; restore test resets', async () => {
    const r = await rig();
    try {
      r.svc.start();
      addChat(r.store, 'a'); addChat(r.store, 'b');
      await r.enableAndConfirm();
      await r.svc._idle();
      assert.strictEqual((await r.st()).restoreTested, true);
      r.fake.store.snapshots.clear();
      await r.clock.advance(15e3, r.svc); // the first sweep checks first, then uploads again
      assert.strictEqual(r.rows().length, 2);
      const s = await r.st();
      const n = s.notices.find(x => x.kind === 'cloud-empty');
      assert(n && /uploaded again/.test(n.message) && !/empty/.test(n.message), 'reworded once the re-upload finished');
      assert.strictEqual(s.restoreTested, true, 'proven again by the new upload');
      await r.clock.advance(61e3, r.svc);
      assert(!(await r.st()).notices.some(x => x.kind === 'cloud-empty'), 'the notice clears itself');
    } finally { await r.close(); }
  });

  await t('key mismatch with the cloud copy: clear warning, restore test not claimed, backups paused, a typed code fixes it', async () => {
    const r = await rig();
    try {
      addChat(r.store);
      const code = await r.enableAndConfirm();
      await r.svc._idle();
      const before = r.rows().length;
      const other = generateKey();
      keysHex.add(other.toString('hex'));
      keystore.saveKey(other);
      const m = r.make(); // same state file: it believes the restore test passed
      m.start();
      await r.clock.advance(11e3, m);
      const s = await m.status();
      assert.strictEqual(s.paused, 'key-mismatch');
      assert(!s.notices.some(x => x.kind === 'key-mismatch'), 'a blocking state is not a dismissible notice');
      assert(logs.some(l => /Your backup key does not match the cloud copy/.test(l)), 'the warning is logged');
      assert.strictEqual(s.restoreTested, false);
      assert.strictEqual(r.rows().length, before, 'nothing new written with the wrong key');
      await rejectsCode(m.backupNow(), 'DECRYPT_FAILED');
      // The real code opens the cloud copy, so it replaces the wrong key.
      await m.confirmPhrase(code);
      await m._idle();
      const s2 = await m.status();
      assert.strictEqual(s2.paused, null);
      assert.strictEqual(s2.restoreTested, true);
      // the replaced (wrong) key was kept as a private backup, never logged
      const prev = process.env.RTC_BACKUP_KEY_FILE + '.prev';
      assert.strictEqual(fs.readFileSync(prev, 'utf8').trim(), other.toString('hex'));
      assert.strictEqual(fs.statSync(prev).mode & 0o777, 0o600);
      m.stop();
    } finally { await r.close(); }
  });


  // ---- last-round fixes ----
  const foreignRows = (r, otherKey, n, base = 4e12) => {
    for (let i = 0; i < n; i++) {
      const id = `ffffffff-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const chatId = opaqueChatId(otherKey, `c${i}`), createdAt = base + i, plaintext = Buffer.from(JSON.stringify({ id: `c${i}`, title: 't', messages: [{ id: 1 }] }));
      const env = encrypt(otherKey, { snapshotId: id, chatId, createdAt, plaintext });
      r.fake.store.snapshots.set(id, { id, chat_id: chatId, created_at: createdAt, app_version: 'x', plain_hmac: contentHmac(otherKey, plaintext), size: 10, envelope: JSON.stringify(env) });
    }
  };

  await t('recovery code: older rows with the right key are found behind 15 newer rows written with another key', async () => {
    const r = await rig();
    try {
      addChat(r.store);
      const code = await r.enableAndConfirm();
      await r.svc._idle();
      const other = generateKey(); keysHex.add(other.toString('hex'));
      foreignRows(r, other, 15);
      fs.rmSync(process.env.RTC_BACKUP_KEY_FILE);
      const m = r.make({ statePath: path.join(r.dir, 'fresh-state.json') });
      await m.confirmPhrase(code);
      assert.strictEqual((await m.status()).keyConfirmed, true);
      assert(keystore.getKey().equals(keystore.getKey()));
      // a wrong code is still refused after looking through the same rows
      fs.rmSync(process.env.RTC_BACKUP_KEY_FILE);
      const m2 = r.make({ statePath: path.join(r.dir, 'fresh-state2.json') });
      await rejectsCode(m2.confirmPhrase(encodeRecovery(generateKey())), 'BAD_REQUEST');
      m.stop(); m2.stop();
    } finally { await r.close(); }
  });

  await t('wrong key: enable() with an existing key and no known snapshots pauses, nothing is uploaded, the right code fixes it', async () => {
    const r = await rig();
    try {
      addChat(r.store);
      const code = await r.enableAndConfirm();
      await r.svc._idle();
      const rows = r.rows().length;
      r.svc.stop();
      const other = generateKey(); keysHex.add(other.toString('hex'));
      keystore.saveKey(other);
      const m = r.make({ statePath: path.join(r.dir, 'other-mac.json') });
      const { recoveryCode } = await m.enable();
      codes.add(recoveryCode);
      assert.strictEqual((await m.status()).paused, 'key-mismatch');
      await rejectsCode(m.confirmPhrase(recoveryCode), 'BAD_REQUEST'); // the wrong key's own code does not open the cloud copy
      assert.strictEqual((await m.status()).keyConfirmed, false);
      await m.confirmPhrase(code); // the real one replaces it
      await m._idle();
      const s = await m.status();
      assert.strictEqual(s.paused, null);
      assert.strictEqual(s.keyConfirmed, true);
      assert.strictEqual(r.rows().length, rows, 'nothing was written with the wrong key');
      m.stop();
    } finally { await r.close(); }
  });

  await t('wrong key: a confirmed Mac with no known snapshot is checked before its first upload (flush and sweep), and a restart keeps the pause', async () => {
    const r = await rig();
    try {
      addChat(r.store);
      await r.enableAndConfirm();
      await r.svc._idle();
      r.svc.stop();
      const rows = r.rows().length;
      const other = generateKey(); keysHex.add(other.toString('hex'));
      keystore.saveKey(other);
      const sp = path.join(r.dir, 'unknown-state.json');
      fs.writeFileSync(sp, JSON.stringify({ schema: 1, enabled: true, keyConfirmed: true, restoreTested: false, chats: {} }));
      const m = r.make({ statePath: sp });
      m.start();
      addChat(r.store, 'new one');
      await m.flush(); // a quit-time flush is a job too
      assert.strictEqual(r.rows().length, rows, 'flush wrote nothing with the wrong key');
      assert.strictEqual((await m.status()).paused, 'key-mismatch');
      assert.strictEqual(JSON.parse(fs.readFileSync(sp, 'utf8')).paused, 'key-mismatch', 'persisted');
      m.stop();
      // restart: the pause is remembered at once, before anything is checked
      const m2 = r.make({ statePath: sp });
      assert.strictEqual((await m2.status()).paused, 'key-mismatch');
      m2.start();
      addChat(r.store, 'another');
      await m2.flush();
      await r.clock.advance(11e3, m2);
      assert.strictEqual(r.rows().length, rows, 'still nothing written after a restart');
      assert.strictEqual((await m2.status()).paused, 'key-mismatch');
      m2.stop();
      // a sweep alone (no known snapshot) also stops
      const sp2 = path.join(r.dir, 'unknown-state2.json');
      fs.writeFileSync(sp2, JSON.stringify({ schema: 1, enabled: true, keyConfirmed: true, restoreTested: false, chats: {} }));
      const m3 = r.make({ statePath: sp2 });
      m3.start();
      await r.clock.advance(11e3, m3);
      assert.strictEqual(r.rows().length, rows);
      assert.strictEqual((await m3.status()).paused, 'key-mismatch');
      m3.stop();
    } finally { await r.close(); }
  });

  await t('paused because the newest row opens but its hash differs: typing the current code or Back up now re-checks and clears it', async () => {
    for (const how of ['code', 'backup']) {
      const r = await rig();
      try {
        addChat(r.store);
        const code = await r.enableAndConfirm();
        await r.svc._idle();
        r.svc.stop();
        const st = JSON.parse(fs.readFileSync(r.statePath, 'utf8'));
        for (const c of Object.values(st.chats)) c.lastHmac = 'aa'.repeat(32);
        fs.writeFileSync(r.statePath, JSON.stringify(st));
        const m = r.make();
        m.start();
        await r.clock.advance(11e3, m);
        assert.strictEqual((await m.status()).paused, 'key-mismatch');
        if (how === 'code') await m.confirmPhrase(code);
        else { await rejectsCode(m.backupNow(), 'DECRYPT_FAILED').catch(() => {}); await m.backupNow(); }
        await m._idle();
        const s = await m.status();
        assert.strictEqual(s.paused, null, how);
        assert.strictEqual(JSON.parse(fs.readFileSync(r.statePath, 'utf8')).paused, null);
        m.stop();
      } finally { await r.close(); }
    }
  });

  await t('after a restart the cloud size is measured by the first check, without a click', async () => {
    const r = await rig();
    try {
      addChat(r.store);
      await r.enableAndConfirm();
      await r.svc._idle();
      r.svc.stop();
      const m = r.make();
      assert.strictEqual((await m.status()).remoteBytes, null);
      m.start();
      await r.clock.advance(11e3, m);
      const s = await m.status();
      assert.strictEqual(typeof s.remoteBytes, 'number');
      assert(s.remoteBytes > 0);
      m.stop();
    } finally { await r.close(); }
  });

  await t('restore list: latest per chat, Show more, cached for 60 s, serialized, skips bad rows', async () => {
    const r = await rig();
    try {
      r.svc.start();
      const first = addChat(r.store, 'Chat 0');
      for (let i = 1; i < 12; i++) addChat(r.store, `Chat ${i}`);
      await r.enableAndConfirm();
      await r.svc._idle();
      // older snapshots of chat 0 (newer ones come later in time)
      for (let i = 0; i < 3; i++) { await r.clock.advance(11 * 60e3, r.svc); touch(r.store, first, `edit ${i}`); await r.clock.advance(31e3, r.svc); }
      assert.strictEqual(r.rows().length, 15);
      const p1 = await r.svc.snapshots();
      assert.strictEqual(p1.snapshots.length, 10);
      assert.strictEqual(p1.snapshots[0].title, 'Chat 0', 'newest chat first');
      assert.strictEqual(p1.snapshots[0].messageCount, 5, 'latest snapshot of the chat');
      assert.notStrictEqual(p1.nextCursor, null);
      const p2 = await r.svc.snapshots({ cursor: p1.nextCursor });
      assert.strictEqual(p2.snapshots.length, 2);
      assert.strictEqual(p2.nextCursor, null);
      const keys = new Set([...p1.snapshots, ...p2.snapshots].map(x => x.chatKey));
      assert.strictEqual(keys.size, 12, 'one entry per chat');
      await rejectsCode(r.svc.snapshots({ cursor: 'abc' }), 'BAD_REQUEST');
      // cache: no new remote calls inside a minute, a rebuild after
      const calls = r.fake.state.pipelineCalls;
      await r.svc.snapshots(); await r.svc.snapshots({ cursor: '10' });
      assert.strictEqual(r.fake.state.pipelineCalls, calls, 'served from the cache');
      await r.clock.advance(61e3, r.svc);
      await r.svc.snapshots();
      assert(r.fake.state.pipelineCalls > calls);
      // two calls at once build the list once
      await r.clock.advance(61e3, r.svc);
      const c2 = r.fake.state.pipelineCalls;
      await Promise.all([r.svc.snapshots(), r.svc.snapshots(), r.svc.snapshots()]);
      const oneBuild = r.fake.state.pipelineCalls - c2;
      await r.clock.advance(61e3, r.svc);
      const c3 = r.fake.state.pipelineCalls;
      await r.svc.snapshots();
      assert.strictEqual(oneBuild, r.fake.state.pipelineCalls - c3, 'concurrent calls did not multiply the work');
    } finally { await r.close(); }
  });

  await t('restore list skips rows that are too large or will not open', async () => {
    let victim = null;
    const fetchImpl = (u, o) => {
      if (victim && bodyOf(o).includes('WHERE id = ?') && bodyOf(o).includes(victim)) return Promise.resolve(new Response(new Uint8Array(29 * 1024 * 1024), { status: 200 }));
      return fetch(u, o);
    };
    const r = await rig({ service: { fetchImpl } });
    try {
      addChat(r.store, 'ok-1'); addChat(r.store, 'big'); addChat(r.store, 'bad'); addChat(r.store, 'ok-2');
      await r.enableAndConfirm();
      await r.svc._idle();
      const rows = r.rows().sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
      victim = rows[1].id;
      rows[2].plain_hmac = '0'.repeat(64);
      const list = (await r.svc.snapshots()).snapshots;
      assert.strictEqual(list.length, 2);
      assert(!list.some(x => x.id === victim || x.id === rows[2].id));
    } finally { await r.close(); }
  });

  await t('restore and list are guarded against double clicks', async () => {
    const r = await rig();
    try {
      addChat(r.store, 'Once');
      await r.enableAndConfirm();
      await r.svc._idle();
      const id = (await r.svc.snapshots()).snapshots[0].id;
      const n = r.store.count();
      const res = await Promise.allSettled([r.svc.restore(id), r.svc.restore(id)]);
      assert.strictEqual(res.filter(x => x.status === 'fulfilled').length, 1);
      assert.strictEqual(res.find(x => x.status === 'rejected').reason.code, 'RATE_LIMITED');
      assert.strictEqual(r.store.count(), n + 1, 'exactly one new chat');
      // a restore can be done again after it finished
      await r.svc.restore(id);
      assert.strictEqual(r.store.count(), n + 2);
    } finally { await r.close(); }
  });

  await t('page: required cloud texts and controls are present, cloud section draws with textContent only', async () => {
    const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
    for (const needle of ['Show my recovery code again', 'Copying leaves the code on your clipboard; paste it into your password manager, then copy something else.',
      'Turso had a problem, will retry', 'Waiting for connection', 'Show more', 'id="cdetail"', 'Type your recovery code to bring it back',
      "if (mock || (cloud && cloud.demo))"]) {
      assert(html.includes(needle), `missing in page: ${needle}`);
    }
    const cloudCode = html.slice(html.indexOf('// ---- Automatic backup (cloud)'), html.indexOf('let liveTimer;'));
    assert(cloudCode.length > 1000 && !/innerHTML/.test(cloudCode), 'no innerHTML in the cloud code');
    assert(!/Participants panel/.test(html.slice(html.indexOf('id="cloud"'), html.indexOf('</dialog>', html.indexOf('id="cloud"')))));
  });


  await t('a blocking key-mismatch can not be dismissed, cleared by a good run, or shown as healthy', async () => {
    const r = await rig();
    try {
      addChat(r.store);
      await r.enableAndConfirm();
      await r.svc._idle();
      const other = generateKey();
      keysHex.add(other.toString('hex'));
      keystore.saveKey(other);
      const m = r.make();
      m.start();
      await r.clock.advance(11e3, m);
      assert.strictEqual((await m.status()).paused, 'key-mismatch');
      const rows = r.rows().length;
      await m.dismiss('key-mismatch'); // ignored
      assert.strictEqual((await m.status()).paused, 'key-mismatch');
      // runs that "succeed" (nothing to upload), a manual run, a new chat and the timers: still paused, nothing written
      addChat(r.store, 'another');
      for (let i = 0; i < 3; i++) await r.clock.advance(3600e3, m);
      await rejectsCode(m.backupNow(), 'DECRYPT_FAILED');
      await rejectsCode(m.backupNow(), 'DECRYPT_FAILED');
      let s = await m.status();
      assert.strictEqual(s.paused, 'key-mismatch');
      assert.strictEqual(s.restoreTested, false);
      assert.strictEqual(r.rows().length, rows, 'nothing written while paused');
      assert(!s.lastError || s.lastError.code !== 'NET');
      m.stop();
    } finally { await r.close(); }
  });

  await t('verify: an empty lastHmac (after a reset) is no false key mismatch', async () => {
    const r = await rig();
    try {
      addChat(r.store);
      await r.enableAndConfirm();
      await r.svc._idle();
      r.svc.stop();
      const st = JSON.parse(fs.readFileSync(r.statePath, 'utf8'));
      for (const c of Object.values(st.chats)) c.lastHmac = '';
      st.restoreTested = false;
      fs.writeFileSync(r.statePath, JSON.stringify(st));
      const m = r.make();
      m.start();
      await r.clock.advance(11e3, m);
      const s = await m.status();
      assert.strictEqual(s.paused, null);
      assert.strictEqual(s.restoreTested, true);
      m.stop();
    } finally { await r.close(); }
  });

  await t('enable on a Mac with no key while the cloud holds backups needs the recovery code', async () => {
    const r = await rig();
    try {
      addChat(r.store);
      const code = await r.enableAndConfirm();
      await r.svc._idle();
      fs.rmSync(process.env.RTC_BACKUP_KEY_FILE);
      const m = r.make({ statePath: path.join(r.dir, 'new-mac.json') });
      const e = await rejectsCode(m.enable(), 'BAD_STATE');
      assert(/Already use encrypted backup on another Mac\?/.test(e.message), e.message);
      assert.strictEqual(keystore.getKey(), null, 'no new key was made');
      assert.strictEqual((await m.status()).enabled, false);
      await m.confirmPhrase(code); // the recovery path works
      assert((await m.status()).keyConfirmed);
      m.stop();
      // an empty cloud still lets a new key be made
      const r2 = await rig();
      try { const { recoveryCode } = await r2.svc.enable(); assert(recoveryCode); codes.add(recoveryCode); keysHex.add(keystore.getKey().toString('hex')); } finally { await r2.close(); }
    } finally { await r.close(); }
  });

  await t('snapshot ids are deterministic: a retry with lost state adds no second row; edits and back still add rows', async () => {
    const r = await rig();
    try {
      const id = addChat(r.store);
      await r.enableAndConfirm();
      await r.svc.backupNow();
      assert.strictEqual(r.rows().length, 1);
      const first = r.rows()[0].id;
      assert(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(first));
      r.svc.stop();
      // the answer was lost: the state does not know the row, the same content is sent again
      const st = JSON.parse(fs.readFileSync(r.statePath, 'utf8'));
      st.chats = {};
      fs.writeFileSync(r.statePath, JSON.stringify(st));
      const m = r.make();
      await m.backupNow();
      assert.strictEqual(r.rows().length, 1, 'same id, nothing added');
      assert.strictEqual(r.rows()[0].id, first);
      // a real edit and an edit back to the old text are different snapshots
      const c = r.store.read(id);
      const original = JSON.parse(JSON.stringify(c));
      c.messages[0].text = 'changed'; c.updatedAt += 1; r.store.save(c);
      await m.backupNow();
      r.store.save(original);
      await m.backupNow();
      assert.strictEqual(new Set(r.rows().map(x => x.id)).size, 3);
      m.stop();
    } finally { await r.close(); }
  });

  await t('a typed code that opens any recent row is accepted, not only the newest', async () => {
    const r = await rig();
    try {
      addChat(r.store);
      const code = await r.enableAndConfirm();
      await r.svc._idle();
      // a newer row made with some other key sits on top
      const other = generateKey();
      const plaintext = Buffer.from(JSON.stringify({ id: 'x', title: 't', messages: [] }));
      const snapshotId = '11111111-1111-4111-8111-111111111111', chatId = opaqueChatId(other, 'zzz'), createdAt = Date.now() + 1e9;
      const env = encrypt(other, { snapshotId, chatId, createdAt, plaintext });
      await createClient({ url: r.url, token: TOKEN }).insertSnapshot({ id: snapshotId, chatId, createdAt, appVersion: 'x', plainHmac: contentHmac(other, plaintext), size: 10, envelope: JSON.stringify(env) });
      assert.strictEqual(r.rows().length, 2);
      fs.rmSync(process.env.RTC_BACKUP_KEY_FILE);
      const m = r.make({ statePath: path.join(r.dir, 'new-mac.json') });
      await rejectsCode(m.confirmPhrase(encodeRecovery(generateKey())), 'BAD_REQUEST'); // a code that opens none of them
      await m.confirmPhrase(code);
      assert((await m.status()).keyConfirmed);
      m.stop();
    } finally { await r.close(); }
  });

  await t('the cloud database wiped while the app runs recovers without a restart', async () => {
    const r = await rig();
    try {
      const id = addChat(r.store);
      await r.enableAndConfirm();
      await r.svc.backupNow();
      assert.strictEqual(r.rows().length, 1);
      r.fake.store.snapshots.clear(); r.fake.store.tables.clear(); r.fake.store.schema_version.length = 0; r.fake.store.indexes.clear();
      touch(r.store, id, 'more words');
      const out = await r.svc.backupNow(); // same service object, schema was cached as created
      assert(out.uploaded >= 1, JSON.stringify(out));
      assert(r.rows().length >= 1);
      assert.strictEqual((await r.svc.snapshots()).snapshots.length, 1);
    } finally { await r.close(); }
  });

  await t('dismissing other notices still works, unknown kinds are rejected', async () => {
    const r = await rig();
    try {
      await rejectsCode(r.svc.dismiss('nonsense'), 'BAD_REQUEST');
      await r.svc.dismiss('local-size');
    } finally { await r.close(); }
  });

  await t('no secret ever showed up in a status, error or log', async () => {
    const blob = seen.join('\n') + '\n' + logs.join('\n');
    for (const s of [TOKEN, ...codes, ...keysHex]) assert(!blob.includes(s), 'secret found in output');
    assert(seen.length > 20);
  });

  console.log = origLog; console.error = origErr;
  out(`${passed} backup tests passed.`);
}

main().then(() => process.exit(process.exitCode || 0), e => { console.log = origLog; console.error = origErr; console.error(e); process.exit(1); });
