const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { Room } = require('./room');
const { cliAdapter, mockAdapter, geminiApiAdapter, redactGeminiKey, availableAgents } = require('./adapters');
const { safeMarkdown, exportChat, parseArchive, writeAtomic, MAX_BYTES, MAX_MESSAGES } = require('./archive');

// Offline: fetch is stubbed and the key file is a temporary fake, never the real one.
async function testGemini() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtc-test-'));
  const keyFile = path.join(dir, 'gemini-key');
  const KEY = 'fake-test-key-123';
  const realFetch = global.fetch;
  process.env.RTC_GEMINI_KEY_FILE = keyFile;
  try {
    let calls = 0, sent;
    const reply = (status, body) => {
      global.fetch = async (url, opts) => { calls++; sent = { url, opts }; return new Response(JSON.stringify(body), { status }); };
    };
    const ask = geminiApiAdapter({ name: 'Gemini' });
    const agents = [{ name: 'Claude', type: 'cli' }, { name: 'Gemini', type: 'gemini-api' }];
    const shown = (opts) => availableAgents(agents, opts).map(a => a.name);

    // Missing and empty key files: agent hidden (except in mock mode), no request made.
    reply(200, {});
    for (const content of [null, '  \n']) {
      if (content !== null) fs.writeFileSync(keyFile, content);
      assert.deepStrictEqual(shown(), ['Claude']);
      assert.deepStrictEqual(shown({ mock: true }), ['Claude', 'Gemini']);
      await assert.rejects(ask('hi'), /missing or empty/);
    }
    assert.strictEqual(calls, 0);

    fs.writeFileSync(keyFile, KEY + '\n');
    assert.deepStrictEqual(shown(), ['Claude', 'Gemini']);

    // Success: only model_output text is returned.
    reply(200, { steps: [
      { type: 'thought', content: [{ type: 'text', text: 'secret thought' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'Hello ' }, { type: 'text', text: 'there' }] },
    ] });
    assert.strictEqual(await ask('hi'), 'Hello there');
    assert(!sent.url.includes(KEY));
    assert.strictEqual(sent.opts.headers['x-goog-api-key'], KEY);
    assert.strictEqual(sent.opts.redirect, 'error');
    assert.deepStrictEqual(JSON.parse(sent.opts.body), { model: 'gemini-3.5-flash-lite', input: 'hi', store: false });

    // Errors never contain the key, even if the server or fetch echoes it.
    const rejects = (pattern) => assert.rejects(ask('hi'), e => {
      assert.match(e.message, pattern);
      assert(!e.message.includes(KEY), 'key leaked');
      return true;
    });
    for (const [status, pattern] of [[400, /HTTP 400/], [401, /HTTP 401/], [403, /HTTP 403/], [404, /not found/], [429, /HTTP 429/], [500, /HTTP 500/]]) {
      reply(status, { error: { message: `bad ${KEY}` } });
      await rejects(pattern);
    }
    reply(200, { status: 'completed', steps: [] });
    await rejects(/empty or blocked/);
    global.fetch = async () => { throw new TypeError(`fetch failed ${KEY}`); };
    await rejects(/cannot reach/);
    global.fetch = async () => { throw new DOMException('slow', 'TimeoutError'); };
    await rejects(/timed out/);

    // Redaction: replies, errors and user text are cleaned before they are stored, broadcast or re-sent.
    const events = [], prompts = [];
    const file = path.join(dir, 'transcript.json');
    fs.writeFileSync(file, JSON.stringify([{ id: 1, author: 'You', role: 'user', text: `old ${KEY}` }]));
    const room = new Room({
      agents: [{ name: 'A' }, { name: 'B' }],
      adapters: {
        A: async (p) => { prompts.push(p); return `reply ${KEY}`; },
        B: async () => { throw new Error(`error ${KEY}`); },
      },
      onEvent: e => events.push(e),
      file,
      redact: redactGeminiKey,
    });
    await room.ask(`user ${KEY}`, ['A', 'B']);
    for (const s of [JSON.stringify(room.messages), JSON.stringify(events), fs.readFileSync(file, 'utf8'), ...prompts]) {
      assert(!s.includes(KEY), 'key leaked');
    }
    for (const t of ['old', 'user', 'reply', 'error']) assert(JSON.stringify(room.messages).includes(`${t} [key hidden]`));

    // Stop aborts the in-flight request and leaves no failure notice.
    let signal;
    global.fetch = (url, opts) => new Promise((resolve, reject) => {
      signal = opts.signal;
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
    const slow = new Room({ agents: [{ name: 'Gemini' }], adapters: { Gemini: ask } });
    const running = slow.ask('hi', ['Gemini'], 2);
    assert.strictEqual(signal.aborted, false);
    slow.stop();
    await running;
    assert.strictEqual(signal.aborted, true);
    assert.deepStrictEqual(slow.messages.map(m => m.role), ['user']);

    // The timeout still reports as a timeout.
    const keepAlive = setTimeout(() => {}, 1000); // AbortSignal.timeout alone does not keep Node running
    await assert.rejects(geminiApiAdapter({ name: 'Gemini', timeoutMs: 10 })('hi'), /timed out/);
    clearTimeout(keepAlive);

    // A malformed key file is refused before fetch can quote it.
    fs.writeFileSync(keyFile, `${KEY}\nsecond line`);
    await rejects(/only the key/);
  } finally {
    global.fetch = realFetch;
    delete process.env.RTC_GEMINI_KEY_FILE;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Uses the real config.json, with Node standing in for each CLI and printing the arguments it was given.
async function testModes() {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
  const agent = name => config.agents.find(a => a.name === name);
  const argv = async (name, options) => {
    const cfg = agent(name);
    const echo = ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--'];
    return JSON.parse(await cliAdapter({ ...cfg, command: process.execPath, args: [...echo, ...cfg.args] })('hi', options));
  };
  const claude = (model, effort) => ['-p', '--model', model, '--effort', effort];
  const codex = (model, effort) => ['exec', '-s', 'read-only', '--skip-git-repo-check', '--ephemeral', '-m', model, '-c', `model_reasoning_effort=${effort}`, '-'];
  for (const options of [undefined, { mode: 'normal' }]) {
    assert.deepStrictEqual(await argv('Claude', options), claude('sonnet', 'low'));
    assert.deepStrictEqual(await argv('Codex', options), codex('gpt-5.6-luna', 'low'));
  }
  assert.deepStrictEqual(await argv('Claude', { mode: 'advanced' }), claude('opus', 'high'));
  assert.deepStrictEqual(await argv('Codex', { mode: 'advanced' }), codex('gpt-5.6-terra', 'high'));
  // An id that is not in the config adds nothing.
  assert.deepStrictEqual(await argv('Claude', { mode: 'toString' }), ['-p']);

  // The mode stays the same for every round, and agents not listed use normal.
  const log = [];
  const room = new Room({ agents: [{ name: 'A' }, { name: 'B' }], adapters: { A: mockAdapter('A', log), B: mockAdapter('B', log) } });
  await room.ask('x', ['A', 'B'], 3, { A: 'advanced' });
  assert.deepStrictEqual(log.map(l => `${l.name} ${l.mode}`), Array(3).fill(['A advanced', 'B normal']).flat());
  await room.ask('y', ['A']);
  assert.strictEqual(log.at(-1).mode, 'normal');

  // Gemini picks its model per call.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtc-modes-'));
  const realFetch = global.fetch;
  process.env.RTC_GEMINI_KEY_FILE = path.join(dir, 'gemini-key');
  try {
    fs.writeFileSync(process.env.RTC_GEMINI_KEY_FILE, 'fake-mode-key-789');
    let model;
    global.fetch = async (url, opts) => {
      model = JSON.parse(opts.body).model;
      return new Response(JSON.stringify({ steps: [{ type: 'model_output', content: [{ type: 'text', text: 'ok' }] }] }));
    };
    const ask = geminiApiAdapter(agent('Gemini'));
    for (const [mode, expected] of [[undefined, 'gemini-3.5-flash-lite'], ['advanced', 'gemini-3.6-flash'], ['normal', 'gemini-3.5-flash-lite']]) {
      await ask('hi', { mode });
      assert.strictEqual(model, expected);
    }
  } finally {
    global.fetch = realFetch;
    delete process.env.RTC_GEMINI_KEY_FILE;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const SERVER_FILES = ['server.js', 'room.js', 'archive.js', 'adapters.js', 'config.json', 'package.json'];
const freePort = () => new Promise(resolve => {
  const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

// Runs a mock server from a temporary copy, so the project transcript.json and the real key are never touched.
async function testServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtc-server-'));
  for (const f of SERVER_FILES) fs.copyFileSync(path.join(__dirname, f), path.join(dir, f));
  const keyFile = path.join(dir, 'gemini-key');
  const KEY = 'fake-server-key-456';
  fs.writeFileSync(keyFile, KEY);
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(dir, 'server.js'), '--mock'], {
    env: { ...process.env, PORT: String(port), RTC_GEMINI_KEY_FILE: keyFile },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const call = (url, body, host = `127.0.0.1:${port}`) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: url, method: body ? 'POST' : 'GET',
      headers: { Host: host, ...(body && { 'Content-Type': 'application/json' }) },
    }, res => {
      let s = '';
      res.on('data', d => (s += d));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(s) }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  const idle = async () => {
    for (;;) {
      const { body } = await call('/api/state');
      if (!body.busy) return body;
      await new Promise(r => setTimeout(r, 10));
    }
  };
  try {
    await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', () => reject(new Error('server exited'))); });

    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`]) assert.strictEqual((await call('/api/state', null, host)).status, 200);
    for (const host of [`evil.example:${port}`, '127.0.0.1', `127.0.0.1:${port + 1}`, `[::1]:${port}`]) {
      assert.strictEqual((await call('/api/state', null, host)).status, 403, host);
      assert.strictEqual((await call('/api/ask', { text: 'hi', agents: ['Claude'] }, host)).status, 403, host);
    }

    const ask = async (text, agents, modes) => { const r = await call('/api/ask', { text, agents, modes }); await idle(); return r; };
    // Not standalone mentions: the selected seats answer.
    for (const text of ['mail a@gemini.com', 'a.b@Gemini.com', 'see @gemini.com', 'x@codex', '@Geminis']) {
      assert.deepStrictEqual((await ask(text, ['Claude'])).body.agents, ['Claude'], text);
    }
    // Standalone mentions, including punctuation around them, narrow the request to those seats.
    assert.deepStrictEqual((await ask('@Gemini, @codex', ['Claude', 'Gemini', 'Codex'])).body.agents, ['Gemini', 'Codex']);
    for (const text of ['ask @Gemini.', '(@gemini) hi', '@GEMINI']) {
      assert.deepStrictEqual((await ask(text, ['Claude', 'Gemini'])).body.agents, ['Gemini'], text);
    }
    // A mention of a seat that is off sends nothing, for every agent.
    const before = (await idle()).messages.length;
    for (const [text, agents, name] of [
      ['@Gemini, @codex', ['Claude'], 'Gemini'],
      ['@Gemini, @codex', ['Claude', 'Gemini'], 'Codex'],
      ['@claude hi', [], 'Claude'],
      ['@muse hi', ['Claude'], 'Muse'],
    ]) {
      const r = await ask(text, agents);
      assert.strictEqual(r.status, 400, text);
      assert.strictEqual(r.body.error, `${name} is off. Turn it on to send to it.`);
    }
    assert.strictEqual((await idle()).messages.length, before);
    // Without a seat list, mentions still pick agents, except Gemini.
    assert.deepStrictEqual((await ask('@codex hi')).body.agents, ['Codex']);
    assert.strictEqual((await ask('@Gemini hi')).body.error, 'Select the Gemini seat to send to it.');

    // Modes are listed without their arguments.
    const seats = (await idle()).agents;
    for (const seat of seats) {
      if (seat.name === 'Muse') { assert(!('modes' in seat)); continue; }
      assert.deepStrictEqual(seat.modes.map(m => Object.keys(m)), [['id', 'label', 'model'], ['id', 'label', 'model']]);
      assert.deepStrictEqual(seat.modes.map(m => `${m.id} ${m.label}`), ['normal Normal', 'advanced Advanced']);
      assert(seat.modes.every(m => typeof m.model === 'string' && m.model));
    }
    // Normal is the default; advanced applies only to the agent and request that ask for it.
    const reply = async (modes) => { await ask('hi', ['Claude'], modes); return (await idle()).messages.at(-1).text; };
    assert(!(await reply()).includes('advanced mode'));
    assert((await reply({ Claude: 'advanced' })).includes('advanced mode'));
    assert(!(await reply({ Codex: 'advanced' })).includes('advanced mode'));
    assert(!(await reply({})).includes('advanced mode'));
    // Bad modes are refused and nothing is sent.
    const count = (await idle()).messages.length;
    for (const modes of [null, 'advanced', 1, true, ['advanced'], { Claude: 1 }, { Claude: null }, { Claude: ['advanced'] },
      { Claude: 'turbo' }, { Claude: '--model' }, { Claude: 'toString' }, { Claude: '__proto__' }, { Muse: 'advanced' }]) {
      const r = await ask('hi', ['Claude'], modes);
      assert.strictEqual(r.status, 400, JSON.stringify(modes));
      assert.strictEqual(r.body.error, 'invalid modes');
    }
    assert.strictEqual((await idle()).messages.length, count);

    await ask(`my key is ${KEY}`, ['Claude']);
    assert(!JSON.stringify((await idle()).messages).includes(KEY), 'key leaked');
    assert(!fs.readFileSync(path.join(dir, 'transcript.json'), 'utf8').includes(KEY), 'key stored');
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Export and restore over HTTP. A single manual seat (no --mock) lets a request stay busy; nothing external runs.
async function testArchive() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtc-archive-'));
  for (const f of SERVER_FILES) fs.copyFileSync(path.join(__dirname, f), path.join(dir, f));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ agents: [{ name: 'Muse', type: 'manual' }] }));
  const keyFile = path.join(dir, 'gemini-key');
  const KEY = 'fake-archive-key-321';
  fs.writeFileSync(keyFile, 'fake-unused-key-000');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const file = path.join(dir, 'transcript.json');
  const backups = path.join(dir, 'chat-backups');
  const listBackups = () => (fs.existsSync(backups) ? fs.readdirSync(backups).sort() : []);
  const port = await freePort();
  let child, stream, events = '';

  const start = async () => {
    child = spawn(process.execPath, [path.join(dir, 'server.js')], {
      env: { ...process.env, PORT: String(port), HOME: home, RTC_GEMINI_KEY_FILE: keyFile },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', () => reject(new Error('server exited'))); });
    await new Promise((resolve, reject) => {
      stream = http.get({ host: '127.0.0.1', port, path: '/events', agent: false }, res => {
        res.setEncoding('utf8');
        res.on('data', d => { events += d; resolve(); });
        res.on('error', () => {});
      });
      stream.on('error', reject);
    });
  };
  const stop = async () => {
    stream.destroy();
    const gone = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await gone;
  };

  // chunks: strings or Buffers, written one at a time. Without a length header the body is sent chunked.
  const send = (url, chunks, { type = 'application/json', host = `127.0.0.1:${port}`, chunked = false, between } = {}) => new Promise((resolve, reject) => {
    const headers = { Host: host, 'Content-Type': type };
    if (!chunked) headers['Content-Length'] = chunks.reduce((n, c) => n + Buffer.byteLength(c), 0);
    const req = http.request({ host: '127.0.0.1', port, path: url, method: 'POST', headers, agent: false }, res => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', d => (s += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(s) }));
    });
    req.on('error', reject);
    (async () => {
      for (let i = 0; i < chunks.length; i++) {
        if (i) await (between ? between() : new Promise(r => setTimeout(r, 30)));
        req.write(chunks[i]);
      }
      req.end();
    })().catch(reject);
  });
  const post = (url, obj, options) => send(url, [typeof obj === 'string' ? obj : JSON.stringify(obj)], options);
  const state = () => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/state', agent: false }, res => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', d => (s += d));
      res.on('end', () => resolve(JSON.parse(s)));
    }).on('error', reject);
  });
  const until = async test => { while (!(await test())) await new Promise(r => setTimeout(r, 10)); };

  const msg = (over = {}) => ({ id: 1, author: 'You', role: 'user', text: 'hello', ts: 1700000000000, ...over });
  const chat = (messages = [msg()], over = {}) => ({ format: 'round-table-chat', formatVersion: 1, messages, ...over });

  try {
    await start();

    // Empty chat and bad formats are refused.
    for (const format of ['json', 'md']) assert.strictEqual((await post('/api/export', { format })).status, 400, format);

    const sample = chat([
      msg({ id: 7, text: `café 🎉 ${home}/notes <b>x</b>` }),
      msg({ id: 7, author: 'Claude', role: 'agent', text: '![p](http://x.example/a)\n```\n<keep> ![keep]\n```\n  ~~~~\n<also>' }),
      msg({ id: 2, author: 'system', role: 'system', text: 'a notice' }),
    ]);
    let r = await post('/api/import', sample);
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true, count: 3, backup: null, backupRestorable: null }]);
    assert.deepStrictEqual(listBackups(), []);
    const restored = (await state()).messages;
    assert.deepStrictEqual(restored, sample.messages.map((m, i) => ({ ...m, id: i + 1 })));
    await until(() => events.includes('"type":"restored"'));
    const event = JSON.parse(events.split('\n').find(l => l.includes('"type":"restored"')).slice(6));
    assert.deepStrictEqual(event.messages, restored);

    for (const body of [{}, { format: 'txt' }, { format: ['json'] }]) {
      r = await post('/api/export', body);
      assert.strictEqual(r.status, 400, JSON.stringify(body));
      assert.strictEqual(typeof r.body.error, 'string');
    }
    assert.strictEqual((await post('/api/export', 'null')).status, 400);

    // JSON round trip, including after a restart.
    const saved = (await post('/api/export', { format: 'json' })).body;
    assert.match(saved.filename, /^round-table-chat-\d{4}-\d{2}-\d{2}-\d{4}\.json$/);
    assert.strictEqual(saved.restorable, true);
    const parsed = JSON.parse(saved.content);
    assert.deepStrictEqual(Object.keys(parsed), ['format', 'formatVersion', 'app', 'exportedAt', 'messages']);
    assert.strictEqual(parsed.format, 'round-table-chat');
    assert.strictEqual(parsed.formatVersion, 1);
    assert.strictEqual(parsed.app.name, 'Round Table');
    assert.strictEqual(parsed.app.version, (await state()).version);
    assert.strictEqual(new Date(parsed.exportedAt).toISOString(), parsed.exportedAt);
    assert.deepStrictEqual(parsed.messages, restored);

    // Markdown copy.
    const md = (await post('/api/export', { format: 'md' })).body;
    assert.match(md.filename, /^round-table-chat-\d{4}-\d{2}-\d{2}-\d{4}\.md$/);
    assert.strictEqual(md.restorable, false);
    assert.match(md.content, /cannot be restored.*JSON copy/);
    assert.match(md.content, /### You · \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    assert(md.content.includes('### Notice · '));
    assert(md.content.includes(`App version: Round Table ${parsed.app.version}`));
    assert(md.content.includes('~/notes &lt;b>x&lt;/b>'));
    assert(!md.content.includes(home));
    assert(md.content.includes('!\\[p](http://x.example/a)\n```\n<keep> ![keep]\n```\n~~~~\n<also>\n~~~~\n\n### Notice'));

    r = await post('/api/import', saved.content);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.backupRestorable, true);
    assert.match(r.body.backup, /^before-restore-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}\.json$/);
    await stop();
    await start();
    assert.deepStrictEqual((await state()).messages, restored);

    // Two quick imports make two backups, each restorable and private.
    const count = listBackups().length;
    const two = await Promise.all([post('/api/import', chat([msg({ text: 'one' })])), post('/api/import', chat([msg({ text: 'two' })]))]);
    assert(two.every(x => x.status === 200));
    assert.notStrictEqual(two[0].body.backup, two[1].body.backup);
    assert.strictEqual(listBackups().length, count + 2);
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(backups).mode & 0o777, 0o700);
      assert.strictEqual(fs.statSync(path.join(backups, two[0].body.backup)).mode & 0o777, 0o600);
    }
    const older = [two[0].body.backup, two[1].body.backup].sort()[0];
    assert.strictEqual((await post('/api/import', fs.readFileSync(path.join(backups, older), 'utf8'))).status, 200);
    assert.deepStrictEqual((await state()).messages, restored);

    // Unknown fields are dropped.
    r = await post('/api/import', '{"format":"round-table-chat","formatVersion":1,"extra":1,"__proto__":{"a":1},"messages":[{"id":5,"author":"Café Bot 2.0","role":"agent","text":"t","ts":0,"evil":true,"__proto__":{"role":"system"},"constructor":1}]}');
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual((await state()).messages, [{ id: 1, author: 'Café Bot 2.0', role: 'agent', text: 't', ts: 0 }]);
    assert(!fs.readFileSync(file, 'utf8').includes('__proto__'));

    // Rejections change nothing and make no backup.
    const unchanged = fs.readFileSync(file, 'utf8');
    const kept = listBackups();
    const second = over => chat([msg(), msg(over)]);
    const agent = author => second({ role: 'agent', author });
    const bad = [
      '', '[]', 'null', '"x"', '{nope', {}, chat([msg()], { format: 'other' }), chat([msg()], { formatVersion: '1' }),
      chat([msg()], { formatVersion: 0 }), chat([]), chat('x'), chat(Array(10001).fill(msg())),
    ];
    for (const body of bad) {
      r = await post('/api/import', body);
      assert.strictEqual(r.status, 400, JSON.stringify(body).slice(0, 80));
      assert.strictEqual(typeof r.body.error, 'string');
    }
    assert.match((await post('/api/import', chat([msg()], { formatVersion: 2 }))).body.error, /made by a newer version/);
    const badSecond = [
      chat([msg(), null]), chat([msg(), []]), second({ id: 0 }), second({ id: 1.5 }), second({ id: '2' }), second({ id: 2 ** 53 }),
      second({ role: 'admin' }), second({ author: 'Claude' }), second({ role: 'system' }), second({ text: 5 }), second({ text: undefined }),
      second({ ts: -1 }), second({ ts: 8.64e15 + 1 }), second({ ts: '1' }), second({ ts: null }),
      ...['', 'you', 'SYSTEM', 'You ', ' A', 'A]', '[A', 'A\n', 'A\u0000B', 'A<b>', 'x'.repeat(41), 'constructor', 'toString', '__proto__', 5,
        'User', 'You.', 'system()', 'Ｙｏｕ', 'Sys\u3164tem', 'A:B', 'A\u2028B', 'A\tB', '(A)'].map(agent),
    ];
    for (const body of badSecond) {
      r = await post('/api/import', body);
      assert.strictEqual(r.status, 400, JSON.stringify(body));
      assert.match(r.body.error, /Message 2 /);
    }
    assert.strictEqual((await post('/api/import', chat(), { host: `evil.example:${port}` })).status, 403);
    assert.strictEqual((await post('/api/export', { format: 'json' }, { host: `evil.example:${port}` })).status, 403);
    assert.strictEqual((await post('/api/import', chat(), { type: 'text/plain' })).status, 415);
    assert.strictEqual((await post('/api/export', { format: 'json' }, { type: 'text/plain' })).status, 415);
    assert.strictEqual((await post('/api/import', chat())).headers['access-control-allow-origin'], undefined);
    fs.writeFileSync(file, unchanged); // undo the accepted request just above
    for (const name of listBackups().filter(n => !kept.includes(n))) fs.rmSync(path.join(backups, name));
    await stop();
    await start();

    // Size limits: 10 MB for a restore, 1 MB elsewhere, with or without a length header.
    const big = 'x'.repeat(MAX_BYTES + 1);
    for (const chunked of [false, true]) {
      r = await send('/api/import', [big.slice(0, 5e6), big.slice(5e6)], { chunked });
      assert.strictEqual(r.status, 413);
      assert.match(r.body.error, /10 MB/);
      r = await post('/api/ask', { text: 'x'.repeat(1024 * 1024), agents: ['Muse'] }, { chunked });
      assert.strictEqual(r.status, 413);
      assert.match(r.body.error, /1 MB/);
    }
    assert.strictEqual((await post('/api/ask', '{nope')).status, 400);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), unchanged);
    assert.deepStrictEqual(listBackups(), kept);
    assert.strictEqual((await post('/api/import', chat([msg({ text: 'y'.repeat(2e6) })]))).status, 200);
    assert.strictEqual((await state()).messages[0].text.length, 2e6);

    // A current chat too large to restore is still backed up, and the reply says the copy cannot be restored.
    await stop();
    fs.writeFileSync(file, JSON.stringify([msg({ text: 'z'.repeat(MAX_BYTES) })]));
    await start();
    assert.strictEqual((await post('/api/export', { format: 'json' })).body.restorable, false);
    r = await post('/api/import', chat());
    assert.deepStrictEqual([r.status, r.body.backupRestorable], [200, false]);
    assert(fs.statSync(path.join(backups, r.body.backup)).size > MAX_BYTES);

    // A character split between two chunks arrives whole.
    const bytes = Buffer.from(JSON.stringify(chat([msg({ text: 'a🎉b' })])));
    const cut = bytes.indexOf(Buffer.from('🎉')) + 2;
    assert.strictEqual((await send('/api/import', [bytes.subarray(0, cut), bytes.subarray(cut)], { chunked: true })).status, 200);
    assert.strictEqual((await state()).messages[0].text, 'a🎉b');

    // A key that is only now known is hidden in exports, backups, restores and events.
    assert.strictEqual((await post('/api/import', chat([msg({ text: `secret ${KEY}` })]))).status, 200);
    await until(() => events.includes(`secret ${KEY}`) && events.endsWith('\n\n')); // sent before the key was known
    fs.writeFileSync(keyFile, KEY);
    events = '';
    for (const format of ['json', 'md']) {
      const out = (await post('/api/export', { format })).body.content;
      assert(!out.includes(KEY) && out.includes('[key hidden]'), format);
    }
    r = await post('/api/import', chat([msg({ text: `again ${KEY}` })]));
    assert.strictEqual(r.status, 200);
    const backup = fs.readFileSync(path.join(backups, r.body.backup), 'utf8');
    await until(() => events.includes('"type":"restored"') && events.endsWith('\n\n'));
    for (const s of [JSON.stringify(r.body), JSON.stringify(await state()), events, backup, fs.readFileSync(file, 'utf8')]) {
      assert(!s.includes(KEY), 'key leaked');
    }
    assert(backup.includes('secret [key hidden]'));
    r = await post('/api/import', chat([msg({ role: 'agent', author: KEY })]));
    assert.strictEqual(r.status, 400);
    assert(!r.body.error.includes(KEY));

    // Busy: export works, restore is refused, including when the room gets busy while the file is arriving.
    const before = listBackups();
    const text = JSON.stringify(chat());
    r = await send('/api/import', [text.slice(0, 10), text.slice(10)], {
      between: async () => {
        assert.strictEqual((await post('/api/ask', { text: 'wait', agents: ['Muse'] })).status, 202);
      },
    });
    assert.strictEqual(r.status, 409);
    assert.strictEqual((await state()).busy, true);
    assert.strictEqual((await post('/api/import', chat())).status, 409);
    assert.strictEqual((await post('/api/export', { format: 'json' })).status, 200);
    assert.deepStrictEqual(listBackups(), before);
    await post('/api/stop', {});
    await until(async () => !(await state()).busy);

    // If the backup or the transcript cannot be written, the chat stays as it was.
    const current = (await state()).messages;
    const onDisk = fs.readFileSync(file, 'utf8');
    const fails = async () => {
      r = await post('/api/import', chat([msg({ text: 'replacement' })]));
      assert.strictEqual(r.status, 500);
      assert.match(r.body.error, /not changed/);
      assert.deepStrictEqual((await state()).messages, current);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), onDisk);
    };
    fs.renameSync(backups, `${backups}-aside`);
    fs.writeFileSync(backups, 'in the way');
    await fails();
    fs.rmSync(backups);
    fs.renameSync(`${backups}-aside`, backups);
    fs.mkdirSync(`${file}.tmp`);
    await fails();
    fs.rmdirSync(`${file}.tmp`);

    // An unreadable transcript is copied byte for byte before it is replaced.
    await stop();
    const raw = [Buffer.from([0x5b, 0x7b, 0xff, 0x00]), Buffer.from([0xc3, 0x21])];
    const corrupt = Buffer.concat([raw[0], Buffer.from(KEY), raw[1], Buffer.from(KEY.slice(0, -1))]);
    fs.writeFileSync(file, corrupt);
    await start();
    r = await post('/api/import', chat());
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.backupRestorable, false);
    const hidden = Buffer.concat([raw[0], Buffer.from('[key hidden]'), raw[1], Buffer.from(KEY.slice(0, -1))]);
    assert(fs.readFileSync(path.join(backups, r.body.backup)).equals(hidden));
    assert.strictEqual((await state()).messages.length, 1);
    assert(!fs.existsSync(`${file}.tmp`));

    // New messages continue the numbering.
    await post('/api/ask', { text: 'next', agents: ['Muse'] });
    assert.strictEqual((await state()).messages.at(-1).id, 2);
    await post('/api/stop', {});
  } finally {
    stream?.destroy();
    child?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// A new file is private from the moment it is created; an existing file keeps its mode.
function testWriteAtomic() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtc-write-'));
  const file = path.join(dir, 'chat.json');
  const realWrite = fs.writeFileSync;
  const created = [];
  const modeOf = () => fs.statSync(file).mode & 0o777;
  try {
    fs.writeFileSync = (target, data, options) => { created.push([options.flag, options.mode]); return realWrite(target, data, options); };
    writeAtomic(file, 'a');
    if (process.platform !== 'win32') assert.strictEqual(modeOf(), 0o600);
    fs.chmodSync(file, 0o644);
    writeAtomic(file, 'b');
    if (process.platform !== 'win32') {
      assert.strictEqual(modeOf(), 0o644);
      assert.deepStrictEqual(created, [['wx', 0o600], ['wx', 0o644]]);
    }
  } finally {
    fs.writeFileSync = realWrite;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Fence handling in the Markdown copy, and the limits that make a JSON copy not restorable.
function testMarkdown() {
  const cases = [
    ['<a> ![i](u)', '&lt;a> !\\[i](u)'],
    ['```js\n<a>\n```\n<b>', '```js\n<a>\n```\n&lt;b>'],
    ['~~~\n```\n<a>\n~~~\n<b>', '~~~\n```\n<a>\n~~~\n&lt;b>'],
    ['````\n```\n<a>', '````\n```\n<a>\n````'],
    ['```\n``` x\n<a>', '```\n``` x\n<a>\n```'],
    ['``` a`b\n<a>', '``` a`b\n&lt;a>'],
    ['    ```\n<a>', '    ```\n&lt;a>'],
    ['``\n<a>', '``\n&lt;a>'],
    ['- x\n  ```\n  y\n<a>', '- x\n```\n  y\n<a>\n```'],
    ['```\r<a>\r```\r<b>', '```\n<a>\n```\n&lt;b>'],
    ['``` x y\n<a>\n```\n<b>', '``` x y\n<a>\n```\n&lt;b>'],
  ];
  for (const [input, expected] of cases) assert.strictEqual(safeMarkdown(input), expected, JSON.stringify(input));

  // Math blocks cannot hide a fence from the viewer.
  assert.strictEqual(safeMarkdown('$$\n```\n$$\n<img src=x>'), '\\$\\$\n```\n$$\n<img src=x>\n```');
  for (const [input, expected] of [['  $$', '  \\$\\$'], ['> $$x', '> \\$\\$x'], ['- 1. $$', '- 1. \\$\\$'], ['a $$ b', 'a $$ b'], ['```\n$$\n```', '```\n$$\n```']]) {
    assert.strictEqual(safeMarkdown(input), expected, JSON.stringify(input));
  }

  const app = { version: '0', updated: 'x' };
  const message = text => ({ id: 1, author: 'You', role: 'user', text, ts: 0 });

  // Hiding the home path cannot create a fence after the escaping; authors are escaped even if they look like one.
  const home = os.homedir();
  const md = exportChat('md', [
    message(`${home}~~\n~~~\n<img src=x>\n![p](y)`),
    { ...message('ok'), role: 'agent', author: '```<img>' },
    { ...message(`in ${home}/x`), role: 'agent', author: `${home}/bot` },
  ], app, s => s).content;
  assert(md.includes(safeMarkdown('~~~\n~~~\n<img src=x>\n![p](y)')));
  assert(md.includes('&lt;img src=x>\n!\\[p](y)'));
  assert(md.includes('### ```&lt;img> · '));
  assert(md.includes('### ~/bot · ') && md.includes('in ~/x') && !md.includes(home));

  // Every name the app accepts survives a round trip; a name it refuses is reported as not restorable.
  const from = author => [{ ...message('t'), role: 'agent', author }];
  for (const author of ['Muse (web)', 'C++', "Jo's AI, v2 #1 & co/x", 'Youth', 'System 2']) {
    const out = exportChat('json', from(author), app, s => s);
    assert.strictEqual(out.restorable, true, author);
    assert.strictEqual(parseArchive(JSON.parse(out.content), s => s)[0].author, author);
  }
  for (const author of ['Muse [web]', 'A: B', 'User', 'x'.repeat(41)]) {
    assert.strictEqual(exportChat('json', from(author), app, s => s).restorable, false, author);
  }

  const restorable = messages => exportChat('json', messages, app, s => s).restorable;
  assert.strictEqual(restorable(Array(MAX_MESSAGES).fill(message('a'))), true);
  assert.strictEqual(restorable(Array(MAX_MESSAGES + 1).fill(message('a'))), false);
  assert.strictEqual(restorable([message('é'.repeat(MAX_BYTES / 2))]), false);
}

(async () => {
  const log = [];
  const names = ['Claude', 'Gemini', 'Muse'];
  const room = new Room({
    agents: names.map(name => ({ name })),
    adapters: Object.fromEntries(names.map(n => [n, mockAdapter(n, log)])),
  });

  await room.ask('Research topic X', names, 2);

  // Round 1 is parallel: nobody has seen another agent yet.
  const r1 = log.filter(l => l.name === 'Gemini')[0].prompt;
  assert(r1.includes('[You]: Research topic X'));
  assert(!r1.includes('[Claude]:'), 'parallel round must not leak replies');

  // Round 2 is sequential: Gemini must see Claude's AND Muse's round-1 replies.
  const r2 = log.filter(l => l.name === 'Gemini')[1].prompt;
  assert(r2.includes('[Claude]: Claude mock reply #1'), 'Gemini should see Claude');
  assert(r2.includes('[Muse]: Muse mock reply #1'), 'Gemini should see Muse');

  // Muse in round 2 sees Gemini's round-2 reply (sequential order Claude -> Gemini -> Muse).
  const m2 = log.filter(l => l.name === 'Muse')[1].prompt;
  assert(m2.includes('[Gemini]: Gemini mock reply #2'));

  // Failures are shown, not thrown.
  const bad = new Room({ agents: [{ name: 'A' }], adapters: { A: async () => { throw new Error('boom'); } } });
  await bad.ask('hi', ['A']);
  assert(bad.messages.some(m => m.role === 'system' && m.text.includes('boom')));

  // Round cap.
  const cap = []; const c = new Room({ agents: [{ name: 'A' }], adapters: { A: mockAdapter('A', cap) } });
  await c.ask('x', ['A'], 99);
  assert.strictEqual(cap.length, 5);

  await testGemini();
  await testModes();
  await testServer();
  testWriteAtomic();
  testMarkdown();
  await testArchive();

  console.log('All tests passed.');
})().catch(e => { console.error(e); process.exit(1); });
