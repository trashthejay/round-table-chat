const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { Room } = require('./room');
const { cliAdapter, mockAdapter, geminiApiAdapter, redactGeminiKey, availableAgents } = require('./adapters');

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

  console.log('All tests passed.');
})().catch(e => { console.error(e); process.exit(1); });
