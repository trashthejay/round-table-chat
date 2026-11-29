const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { Room } = require('./room');
const { mockAdapter, geminiApiAdapter, redactGeminiKey, availableAgents } = require('./adapters');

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

// Runs a mock server from a temporary copy, so the project transcript.json and the real key are never touched.
async function testServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtc-server-'));
  for (const f of ['server.js', 'room.js', 'adapters.js', 'config.json', 'package.json']) fs.copyFileSync(path.join(__dirname, f), path.join(dir, f));
  const keyFile = path.join(dir, 'gemini-key');
  const KEY = 'fake-server-key-456';
  fs.writeFileSync(keyFile, KEY);
  const port = await new Promise(resolve => {
    const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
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

    const ask = async (text, agents) => { const r = await call('/api/ask', { text, agents }); await idle(); return r; };
    // Not standalone mentions: the selected seats answer.
    for (const text of ['mail a@gemini.com', 'a.b@Gemini.com', 'see @gemini.com', 'x@codex', '@Geminis']) {
      assert.deepStrictEqual((await ask(text, ['Claude'])).body.agents, ['Claude'], text);
    }
    // Standalone mentions, including punctuation around them.
    assert.deepStrictEqual((await ask('@Gemini, @codex', ['Claude', 'Gemini'])).body.agents, ['Gemini', 'Codex']);
    for (const text of ['ask @Gemini.', '(@gemini) hi', '@GEMINI']) {
      assert.deepStrictEqual((await ask(text, ['Gemini'])).body.agents, ['Gemini'], text);
    }
    // A deselected Gemini seat is not overridden; other agents' mentions still are.
    const before = (await idle()).messages.length;
    for (const agents of [['Claude'], []]) {
      const r = await ask('@Gemini, @codex', agents);
      assert.strictEqual(r.status, 400);
      assert.strictEqual(r.body.error, 'Select the Gemini seat to send to it.');
    }
    assert.strictEqual((await idle()).messages.length, before);
    assert.deepStrictEqual((await ask('@codex hi', ['Claude'])).body.agents, ['Codex']);

    await ask(`my key is ${KEY}`, ['Claude']);
    assert(!JSON.stringify((await idle()).messages).includes(KEY), 'key leaked');
    assert(!fs.readFileSync(path.join(dir, 'transcript.json'), 'utf8').includes(KEY), 'key stored');
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
  await testServer();

  console.log('All tests passed.');
})().catch(e => { console.error(e); process.exit(1); });
