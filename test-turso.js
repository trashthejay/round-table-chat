'use strict';
process.env.RTC_TEST_ALLOW_HTTP = '1';
const assert = require('node:assert');
const { createClient, validateTursoUrl, BackupError } = require('./turso.js');
const { createFakeTurso } = require('./test/fake-turso.js');

const TOKEN = 'SECRET-TOKEN-abc123.def456';
const logs = [];
for (const k of ['log', 'error', 'warn', 'info']) {
  const orig = console[k];
  console[k] = (...a) => { logs.push(a.map(String).join(' ')); };
  console['_' + k] = orig;
}
const messages = [];   // every thrown message, for the secret grep
let passed = 0;

async function t(name, fn) {
  try { await fn(); passed++; process.stdout.write('ok - ' + name + '\n'); }
  catch (e) { process.stdout.write('FAIL - ' + name + '\n' + (e.stack || e) + '\n'); process.exitCode = 1; throw e; }
}
async function rejects(p, code) {
  try { await p; } catch (e) {
    messages.push(e.message);
    assert.ok(e instanceof BackupError, 'expected BackupError, got ' + e);
    assert.strictEqual(e.code, code, 'code ' + e.code + ' (' + e.message + ')');
    return e;
  }
  assert.fail('expected rejection ' + code);
}
const row = (i, extra) => Object.assign({
  id: 's' + String(i).padStart(3, '0'), chatId: 'chat' + (i % 3), createdAt: 1000 + i, appVersion: '0.8.0',
  plainHmac: 'h' + i, size: 100 + i, envelope: { v: 1, alg: 'A256GCM', nonce: 'n', tag: 't', ct: 'c' + i },
}, extra);

async function main() {
  // ---- URL validation ----
  await t('url validation matrix', async () => {
    const ok = {
      'https://my-db-org.turso.io': 'https://my-db-org.turso.io',
      'https://my-db-org.turso.io/': 'https://my-db-org.turso.io',
      'libsql://my-db-org.turso.io': 'https://my-db-org.turso.io',
      'https://MY-DB-Org.TURSO.IO': 'https://my-db-org.turso.io',
      'LIBSQL://a.b.turso.io': 'https://a.b.turso.io',
      'http://127.0.0.1:4567': 'http://127.0.0.1:4567',
    };
    for (const [i, o] of Object.entries(ok)) assert.strictEqual(validateTursoUrl(i), o, i);
    const bad = [
      'http://my-db.turso.io', 'https://turso.io', 'https://evil.com', 'https://evil-turso.io',
      'https://turso.io.evil.com', 'https://my-db.turso.io.evil.com', 'https://my-db.turso.io.',
      'https://user@my-db.turso.io', 'https://user:pw@my-db.turso.io', 'https://evil.com@my-db.turso.io',
      'https://my-db.turso.io:443', 'https://my-db.turso.io:8443', 'https://my-db.turso.io/v2',
      'https://my-db.turso.io/?x=1', 'https://my-db.turso.io#x', 'https://my-db.turso.io?x=1',
      'ftp://my-db.turso.io', 'file:///etc/passwd', 'my-db.turso.io', '', '   ', null, undefined, 42,
      'https://.turso.io', 'https://-a.turso.io', 'https://a b.turso.io', 'https://my-db.turso.io\\@evil.com',
      'http://localhost:4000', 'http://127.0.0.2:4000', 'http://127.0.0.1', 'http://127.0.0.1.evil.com:80',
      'http://[::1]:4000', 'https://127.0.0.1:4000', 'http://user@127.0.0.1:4000', 'http://127.0.0.1:4000/x',
      'libsql://my-db.turso.io:443', 'libsql://evil.com',
    ];
    for (const b of bad) {
      assert.throws(() => validateTursoUrl(b), (e) => e instanceof BackupError && e.code === 'BAD_REQUEST', 'should reject ' + b);
    }
  });

  await t('http 127.0.0.1 refused unless RTC_TEST_ALLOW_HTTP=1', async () => {
    delete process.env.RTC_TEST_ALLOW_HTTP;
    assert.throws(() => validateTursoUrl('http://127.0.0.1:4567'), (e) => e.code === 'BAD_REQUEST');
    assert.throws(() => createClient({ url: 'http://127.0.0.1:4567', token: TOKEN }), (e) => e.code === 'BAD_REQUEST');
    process.env.RTC_TEST_ALLOW_HTTP = '0';
    assert.throws(() => validateTursoUrl('http://127.0.0.1:4567'));
    process.env.RTC_TEST_ALLOW_HTTP = '1';
    assert.strictEqual(validateTursoUrl('http://127.0.0.1:4567'), 'http://127.0.0.1:4567');
    assert.throws(() => validateTursoUrl('http://127.0.0.2:4567'));
    assert.throws(() => validateTursoUrl('http://my-db.turso.io'));
  });

  await t('createClient rejects bad token / url', async () => {
    assert.throws(() => createClient({ url: 'https://a.turso.io', token: '' }), (e) => e.code === 'AUTH');
    assert.throws(() => createClient({ url: 'https://a.turso.io', token: 'a\nb' }), (e) => e.code === 'AUTH');
    assert.throws(() => createClient({ url: 'https://evil.com', token: TOKEN }), (e) => e.code === 'BAD_REQUEST');
  });

  // ---- functional ----
  const fake = createFakeTurso({ token: TOKEN });
  const url = await fake.start();
  const mk = (o) => createClient(Object.assign({ url, token: TOKEN }, o));
  const c = mk();

  try {
    await t('init is idempotent', async () => {
      await c.init(); await c.init();
      assert.strictEqual(fake.store.schema_version.length, 1);
      assert.ok(fake.store.tables.has('snapshots') && fake.store.indexes.has('snapshots_chat_created'));
    });

    await t('insert is idempotent (INSERT OR IGNORE)', async () => {
      assert.deepStrictEqual(await c.insertSnapshot(row(1)), { inserted: true });
      assert.deepStrictEqual(await c.insertSnapshot(row(1, { plainHmac: 'changed' })), { inserted: false });
      assert.strictEqual(fake.store.snapshots.size, 1);
      assert.strictEqual(fake.store.snapshots.get('s001').plain_hmac, 'h1');
    });

    await t('all statements are parameterised with typed args', async () => {
      fake.state.requests.length = 0;
      const evil = "x'); DROP TABLE snapshots;--";
      await c.insertSnapshot(row(2, { id: evil }));
      await c.getSnapshot(evil);
      await c.listSnapshots({ limit: 5, cursor: '1002:' + evil });
      assert.ok(fake.store.tables.has('snapshots'));
      for (const r of fake.state.requests) {
        assert.ok(!r.sql.includes('DROP') && !r.sql.includes(evil), 'value leaked into SQL: ' + r.sql);
      }
      const ins = fake.state.requests[0];
      assert.strictEqual(ins.args.length, 7);
      assert.strictEqual(typeof ins.args[2], 'number');
    });

    await t('list ordering and cursor', async () => {
      for (let i = 3; i <= 9; i++) await c.insertSnapshot(row(i));
      await c.insertSnapshot(row(20, { id: 'tie-b', createdAt: 1005 }));
      await c.insertSnapshot(row(21, { id: 'tie-a', createdAt: 1005 }));
      const all = [];
      let cursor = null, pages = 0;
      do {
        const r = await c.listSnapshots({ limit: 4, cursor });
        assert.ok(r.snapshots.length <= 4);
        for (const s of r.snapshots) { assert.ok(!('envelope' in s)); }
        all.push(...r.snapshots); cursor = r.nextCursor; pages++;
      } while (cursor);
      assert.ok(pages >= 3);
      const times = all.map((s) => s.createdAt);
      assert.deepStrictEqual(times, [...times].sort((a, b) => b - a));
      assert.strictEqual(new Set(all.map((s) => s.id)).size, all.length, 'no duplicates across pages');
      assert.strictEqual(all.length, fake.store.snapshots.size, 'every row seen once');
      const tie = all.filter((s) => s.createdAt === 1005).map((s) => s.id);
      assert.deepStrictEqual(tie, [...tie].sort().reverse());
      const first = await c.listSnapshots({});
      assert.strictEqual(first.snapshots[0].createdAt, Math.max(...times));
      assert.strictEqual((await c.listSnapshots({ limit: 1 })).snapshots.length, 1);
      await rejects(c.listSnapshots({ cursor: 'garbage' }), 'BAD_REQUEST');
    });

    await t('getSnapshot', async () => {
      const g = await c.getSnapshot('s004');
      assert.strictEqual(g.id, 's004');
      assert.strictEqual(g.createdAt, 1004);
      assert.strictEqual(g.size, 104);
      assert.deepStrictEqual(g.envelope, { v: 1, alg: 'A256GCM', nonce: 'n', tag: 't', ct: 'c4' });
      assert.strictEqual(await c.getSnapshot('nope'), null);
      await rejects(c.getSnapshot(''), 'BAD_REQUEST');
    });

    await t('stats', async () => {
      let total = 0; for (const r of fake.store.snapshots.values()) total += r.size;
      assert.deepStrictEqual(await c.stats(), { count: fake.store.snapshots.size, totalBytes: total });
      const empty = createFakeTurso({ token: TOKEN }); const u2 = await empty.start();
      const c2 = createClient({ url: u2, token: TOKEN }); await c2.init();
      assert.deepStrictEqual(await c2.stats(), { count: 0, totalBytes: 0 });
      await empty.stop();
    });

    // ---- error injection ----
    await t('HTTP 500 -> NET', async () => {
      fake.inject({ mode: 'status', status: 500 });
      await rejects(c.stats(), 'NET'); fake.inject(null);
    });
    await t('HTTP 401/403 -> AUTH; wrong token -> AUTH', async () => {
      fake.inject({ mode: 'status', status: 401 }); await rejects(c.stats(), 'AUTH');
      fake.inject({ mode: 'status', status: 403 }); await rejects(c.stats(), 'AUTH');
      fake.inject({ mode: 'status', status: 400 }); await rejects(c.stats(), 'BAD_REQUEST');
      fake.inject(null);
      await rejects(mk({ token: 'wrong-' + TOKEN }).stats(), 'AUTH');
    });
    await t('slow server -> NET after timeout', async () => {
      fake.inject({ mode: 'slow', ms: 3000 });
      const t0 = Date.now();
      const e = await rejects(mk({ timeoutMs: 150 }).stats(), 'NET');
      assert.ok(Date.now() - t0 < 2000);
      assert.match(e.message, /too long/);
      fake.inject(null);
    });
    await t('redirect refused -> NET', async () => {
      fake.inject({ mode: 'redirect' }); await rejects(c.stats(), 'NET'); fake.inject(null);
    });
    await t('oversize list/stat (>5 MB) -> TOO_LARGE', async () => {
      fake.inject({ mode: 'oversize', bytes: 6 * 1024 * 1024 });
      await rejects(c.stats(), 'TOO_LARGE'); await rejects(c.listSnapshots({}), 'TOO_LARGE');
      fake.inject(null);
    });
    await t('oversize snapshot: 28 MB cap -> TOO_LARGE, 6 MB allowed to stream (then bad JSON)', async () => {
      fake.inject({ mode: 'oversize', bytes: 29 * 1024 * 1024 });
      await rejects(c.getSnapshot('s001'), 'TOO_LARGE');
      fake.inject({ mode: 'oversize', bytes: 6 * 1024 * 1024 });
      await rejects(c.getSnapshot('s001'), 'BAD_REQUEST'); // under the snapshot cap: not TOO_LARGE
      fake.inject(null);
    });
    await t('error result inside a 200 response -> BAD_REQUEST, token scrubbed', async () => {
      fake.inject({ mode: 'errorResult' });
      const e = await rejects(c.insertSnapshot(row(50)), 'BAD_REQUEST');
      assert.ok(!e.message.includes(TOKEN));
      fake.inject(null);
      assert.ok(!fake.store.snapshots.has('s050'));
    });
    await t('connection refused -> NET', async () => {
      const dead = createFakeTurso(); const u = await dead.start(); await dead.stop();
      await rejects(createClient({ url: u, token: TOKEN }).stats(), 'NET');
    });
    await t('custom fetchImpl throwing -> NET without leaking', async () => {
      const bad = mk({ fetchImpl: async () => { throw new Error('boom ' + TOKEN + ' ' + url); } });
      const e = await rejects(bad.stats(), 'NET');
      assert.ok(!e.message.includes(TOKEN) && !e.message.includes(url));
    });

    await t('token and full URL never appear in thrown messages or logs', async () => {
      const host = url.replace('http://', '');
      for (const m of messages) {
        assert.ok(!m.includes(TOKEN), 'token in message: ' + m);
        assert.ok(!m.includes(url) && !m.includes(host), 'url in message: ' + m);
      }
      assert.ok(messages.length >= 10);
      for (const l of logs) assert.ok(!l.includes(TOKEN) && !l.includes(url), 'secret in log');
    });
  } finally {
    await fake.stop();
  }
  console._log('All tests passed. (' + passed + ' groups)');
}

main().then(() => { process.stdout.write('All tests passed.\n'); process.exit(process.exitCode || 0); },
  () => process.exit(1));
