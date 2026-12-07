const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Room } = require('./room');
const { ArchiveError, hideHome, MB, MAX_BYTES, buildText, downloadName, buildBackup, parseImport } = require('./archive');
const { BackupError } = require('./backup-crypto');
const { ChatStore, ChatError, isId } = require('./chats');
const { createBackupService, loadConfig, unavailableStatus } = require('./backup-service');
const keystore = require('./keystore');
const { cliAdapter, geminiApiAdapter, geminiKeyFile, redactGeminiKey, availableAgents, mockAdapter } = require('./adapters');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
// Version info: single source of truth is package.json (version) and the latest CHANGELOG.md entry (date).
const VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version; } catch { return 'unknown'; } })();
const UPDATED = (() => {
  try {
    const m = fs.readFileSync(path.join(__dirname, 'CHANGELOG.md'), 'utf8').match(/^## \[[^\]]+\] - (\d{4}-\d{2}-\d{2})/m);
    return m ? m[1] : 'unknown';
  } catch { return 'unknown'; }
})();
const MOCK = process.argv.includes('--mock');
const port = Number(process.env.PORT) || config.port || 3737;
const clients = new Set();
const pendingManual = new Map(); // id -> { resolve, chatId, name, prompt }

function emit(evt) {
  const data = `data: ${JSON.stringify(evt)}\n\n`;
  for (const c of clients) c.write(data);
}

// Manual adapter: for agents with no CLI (e.g. Muse). The UI shows the prompt; you paste the reply back.
function manualAdapter(name) {
  return (prompt, { chatId } = {}) => new Promise((resolve) => {
    const id = crypto.randomUUID();
    pendingManual.set(id, { resolve, chatId, name, prompt });
    emit({ type: 'manual', chatId, id, name, prompt });
  });
}

// Agents without their key are left out entirely.
const agents = availableAgents(config.agents, { mock: MOCK });
const adapters = {};
for (const a of agents) {
  if (MOCK) adapters[a.name] = mockAdapter(a.name);
  else if (a.type === 'cli') adapters[a.name] = cliAdapter(a);
  else if (a.type === 'gemini-api') adapters[a.name] = geminiApiAdapter(a);
  else adapters[a.name] = manualAdapter(a.name);
}

// Mode choices an agent offers. Only the id, label and display name are sent to the page, never the args.
const MODE_LABELS = { normal: 'Normal', advanced: 'Advanced' };
const modesOf = a => Object.entries(MODE_LABELS)
  .filter(([id]) => a.modes && Object.hasOwn(a.modes, id))
  .map(([id, label]) => ({ id, label, model: String(a.modes[id].model || '') }));

// Checks the optional { [agent name]: mode id } from a request. Names without a seat are ignored.
function validModes(modes) {
  if (!modes || typeof modes !== 'object' || Array.isArray(modes)) return false;
  return Object.entries(modes).every(([name, id]) => {
    if (typeof id !== 'string' || !Object.hasOwn(MODE_LABELS, id)) return false;
    const agent = agents.find(a => a.name === name);
    return !agent || id === 'normal' || modesOf(agent).some(m => m.id === id);
  });
}

// Demo mode keeps its chats in its own folder and never reads or moves the real chats.
const store = new ChatStore(path.join(__dirname, MOCK ? 'sessions-demo' : 'sessions'), redactGeminiKey);
// Chats from before v0.7.0 lived in transcript.json: move them into the chat list once.
const notice = MOCK ? null : store.migrate(path.join(__dirname, 'transcript.json'));
if (notice) console.log(notice);

const room = new Room({
  agents,
  adapters,
  onEvent: emit,
  store,
  isPasting: () => pendingManual.size > 0,
  redact: redactGeminiKey,
  app: { version: VERSION, updated: UPDATED },
});

// Optional encrypted cloud backup: only when the settings file exists, never in demo mode.
const cloud = (() => {
  if (MOCK) return null;
  try {
    const cfg = loadConfig();
    if (!cfg) return null;
    return createBackupService({
      store, keystore, config: cfg, redact: redactGeminiKey, appVersion: VERSION,
      importChats: entries => room.importChats(entries),
      onStatus: status => emit({ type: 'cloud', status }),
    });
  } catch { return null; }
})();

const httpError = (status, message) => Object.assign(new Error(message), { status });

// Reads a JSON body of at most `limit` bytes. An oversized one is read to the end but not kept,
// so the sender can still receive the reply.
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let chunks = [], size = 0;
    let tooLarge = Number(req.headers['content-length']) > limit;
    req.on('data', d => {
      size += d.length;
      if (size > limit) tooLarge = true;
      if (tooLarge) chunks = [];
      else chunks.push(d);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (tooLarge) return reject(httpError(413, `That is too large. The limit is ${limit / MB} MB.`));
      // Decoded once, so a character split between two chunks stays whole.
      const s = Buffer.concat(chunks).toString('utf8');
      try { resolve(s ? JSON.parse(s) : {}); } catch { reject(httpError(400, 'That is not valid JSON.')); }
    });
  });
}

// The page names the chat it is showing. If that is no longer the open chat, nothing is done.
function requireActive(body) {
  if (body.chatId !== room.activeId) {
    throw new ChatError(409, 'That chat is no longer open. The page will refresh.', { activeId: room.activeId });
  }
}

// A chat id sent as "target": a wrong shape is the same as an unknown chat.
function requireTarget(body) {
  if (!isId(body.target)) throw new ChatError(404, 'That chat does not exist.');
  return body.target;
}

const opened = () => ({ activeId: room.activeId, chats: room.chats(), messages: room.messages });

const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

function cloudService() {
  if (!cloud) throw new BackupError('NOT_CONFIGURED', 'Cloud backup is not set up.');
  return cloud;
}

// Cloud errors: { ok:false, code, message }. Messages come from the backup service and never hold secrets.
const CLOUD_STATUS = { RATE_LIMITED: 429, NET: 502 };
function cloudError(res, e) {
  const code = e instanceof BackupError ? e.code : (e instanceof ChatError ? 'BAD_STATE' : 'BAD_STATE');
  const message = e instanceof BackupError || e instanceof ChatError ? redactGeminiKey(hideHome(e.message)) : 'Cloud backup ran into a problem.';
  // server: the database answered with an error (as opposed to no connection), so the page can say which.
  return json(res, CLOUD_STATUS[code] || (e instanceof ChatError ? e.status : 400), { ok: false, code, message, ...(e && e.http && { server: true }) });
}

const server = http.createServer(async (req, res) => {
  try {
    // Only our own addresses: stops another website reaching this server through a DNS name it controls.
    const host = String(req.headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return json(res, 403, { error: 'bad host' });
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
    }
    if (req.method === 'GET' && req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'GET' && req.url === '/api/state') {
      return json(res, 200, {
        agents: agents.map(a => {
          const modes = modesOf(a);
          return { name: a.name, type: MOCK ? 'mock' : a.type, ...(modes.length && { modes }) };
        }),
        messages: room.messages,
        chats: room.chats(),
        activeId: room.activeId,
        busy: room.busy,
        pasting: pendingManual.size > 0,
        // Waiting paste requests, so a reloaded page can rebuild the paste card.
        pendingPastes: [...pendingManual].filter(([, p]) => p.chatId === room.activeId)
          .map(([id, p]) => ({ id, name: p.name, prompt: redactGeminiKey(p.prompt) })),
        ...(notice && { notice }),
        mock: MOCK,
        version: VERSION,
        updated: UPDATED,
      });
    }
    if (req.url.startsWith('/api/cloud/')) {
      // A page on another site must not be able to read (or trigger) anything here, even if it could reach this address.
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') return json(res, 403, { ok: false, code: 'BAD_REQUEST', message: 'That request came from another site.' });
    }
    if (req.method === 'GET' && req.url === '/api/cloud/status') {
      return json(res, 200, cloud ? await cloud.status() : { ...unavailableStatus(), ...(MOCK && { demo: true }) });
    }
    if (req.method === 'GET' && (req.url === '/api/cloud/snapshots' || req.url.startsWith('/api/cloud/snapshots?'))) {
      try {
        const q = new URL(req.url, 'http://localhost').searchParams;
        const page = await cloudService().snapshots({ cursor: q.get('cursor') });
        return json(res, 200, { ok: true, snapshots: page.snapshots, nextCursor: page.nextCursor });
      } catch (e) { return cloudError(res, e); }
    }
    if (req.method === 'POST') {
      // Require JSON content type: forces a CORS preflight, so other websites can't trigger this local server.
      if (!(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { error: 'json only' });
      const body = await readBody(req, req.url === '/api/import' ? MAX_BYTES : MB);
      if (req.url === '/api/import') {
        // Everything is checked before anything is made. The open chat is never changed, so this works while busy.
        const entries = parseImport(body, redactGeminiKey);
        let created;
        try {
          created = room.importChats(entries);
        } catch (e) {
          if (e instanceof ChatError) throw e;
          return json(res, 500, { error: `Could not save the restored chats, so nothing was added (${e.code || 'write error'}).` });
        }
        return json(res, 200, { ok: true, created, chats: room.chats() });
      }
      if (!body || typeof body !== 'object') return json(res, 400, { error: 'invalid request' });
      if (req.url.startsWith('/api/cloud/')) {
        try {
          const c = cloudService();
          if (req.url === '/api/cloud/enable') return json(res, 200, { ok: true, ...(await c.enable()) });
          if (req.url === '/api/cloud/confirm-phrase') { await c.confirmPhrase(body.code); return json(res, 200, { ok: true }); }
          if (req.url === '/api/cloud/backup-now') return json(res, 200, { ok: true, ...(await c.backupNow()) });
          if (req.url === '/api/cloud/restore') {
            const r = await c.restore(body.id);
            return json(res, 200, { ok: true, created: r.created, chats: room.chats() });
          }
          if (req.url === '/api/cloud/dismiss') { await c.dismiss(body.kind); return json(res, 200, { ok: true }); }
        } catch (e) { return cloudError(res, e); }
      }
      if (req.url === '/api/chats/new') {
        requireActive(body);
        room.newChat();
        return json(res, 200, opened());
      }
      if (req.url === '/api/chats/select') {
        requireActive(body);
        room.select(requireTarget(body));
        return json(res, 200, opened());
      }
      if (req.url === '/api/chats/delete') {
        requireActive(body);
        room.remove(requireTarget(body));
        return json(res, 200, opened());
      }
      if (req.url === '/api/chats/rename') {
        requireActive(body);
        room.rename(requireTarget(body), body.title);
        return json(res, 200, { chats: room.chats() });
      }
      if (req.url === '/api/chats/download') {
        requireActive(body);
        const chat = room.get(requireTarget(body));
        if (!chat.messages.length) throw new ChatError(400, 'There is nothing to download yet.');
        const now = new Date();
        return json(res, 200, { filename: downloadName(chat.title, now), content: buildText(chat, redactGeminiKey, now) });
      }
      if (req.url === '/api/backup/all') {
        const chats = room.everyChat();
        if (!chats.length) throw new ChatError(400, 'There are no chats with messages to back up yet.');
        return json(res, 200, buildBackup(chats, room.app, redactGeminiKey));
      }
      if (req.url === '/api/ask') {
        requireActive(body);
        let names = (Array.isArray(body.agents) ? body.agents : []).filter(n => Object.hasOwn(adapters, n));
        const text = String(body.text || '').trim();
        if (!text) return json(res, 400, { error: 'empty message' });
        const modes = body.modes === undefined ? {} : body.modes;
        if (!validModes(modes)) return json(res, 400, { error: 'invalid modes' });
        // @mention routing: if the message names agents, only they respond.
        // A mention must stand alone, so addresses like a@gemini.com don't count.
        const mentioned = agents.filter(a => new RegExp(`(?<![\\w.+@-])@${a.name}(?![\\w@-]|\\.\\w)`, 'i').test(text));
        // body.agents lists the switched-on seats, and a mention can't override a seat that is off.
        // Without that list, mentions pick freely, except Gemini, which sends history to Google.
        const off = mentioned.find(a => !names.includes(a.name) && (body.agents !== undefined || a.type === 'gemini-api'));
        if (off) {
          const error = body.agents !== undefined ? `${off.name} is off. Turn it on to send to it.` : 'Select the Gemini seat to send to it.';
          return json(res, 400, { error });
        }
        if (mentioned.length) names = mentioned.map(a => a.name);
        if (!names.length) return json(res, 400, { error: 'pick at least one agent' });
        if (room.busy) return json(res, 409, { error: 'room is busy' });
        room.requireRoomForAsk();
        const chatId = room.activeId;
        room.ask(text, names, Number(body.rounds) || 1, modes).catch(e => emit({ type: 'error', chatId, error: redactGeminiKey(e.message) }));
        return json(res, 202, { ok: true, agents: names });
      }
      if (req.url === '/api/stop') {
        room.stop();
        for (const [id, p] of pendingManual) { p.resolve(''); pendingManual.delete(id); }
        return json(res, 200, { ok: true });
      }
      if (req.url === '/api/manual') {
        const pending = pendingManual.get(body.id);
        if (!pending) return json(res, 404, { error: 'no such pending prompt' });
        pendingManual.delete(body.id);
        pending.resolve(String(body.text || ''));
        return json(res, 200, { ok: true });
      }
      if (req.url === '/api/clear') {
        return json(res, 410, { error: 'Clear was replaced by New chat.' });
      }
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    const status = e instanceof ArchiveError ? 400 : e.status || 500;
    // Unexpected errors can carry paths or secrets: hide them. Our own plain-English errors are shown as they are.
    json(res, status, { error: status === 500 ? redactGeminiKey(hideHome(e.message)) : e.message, ...(e.activeId && { activeId: e.activeId }) });
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Round Table running at http://127.0.0.1:${port}${MOCK ? '  (MOCK mode: no real agents)' : ''}`);
  for (const a of config.agents.filter(a => !agents.includes(a))) {
    console.log(`${a.name} is off (no key). To enable it, save your Gemini API key in ${geminiKeyFile()} and restart. See README.`);
  }
  if (cloud) {
    cloud.start();
    let quitting = false;
    const quit = async () => {
      if (quitting) return;
      quitting = true;
      try { await cloud.flush(3000); } catch { /* best effort */ }
      cloud.stop();
      process.exit(0);
    };
    process.on('SIGINT', quit);
    process.on('SIGTERM', quit);
    process.on('exit', () => cloud.stop());
  }
});
