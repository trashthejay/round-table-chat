const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Room } = require('./room');
const { ArchiveError, MB, MAX_BYTES, exportChat, parseArchive } = require('./archive');
const { cliAdapter, geminiApiAdapter, geminiKeyFile, redactGeminiKey, redactGeminiKeyBytes, availableAgents, mockAdapter } = require('./adapters');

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
const pendingManual = new Map(); // id -> resolve

function emit(evt) {
  const data = `data: ${JSON.stringify(evt)}\n\n`;
  for (const c of clients) c.write(data);
}

// Manual adapter: for agents with no CLI (e.g. Muse). The UI shows the prompt; you paste the reply back.
function manualAdapter(name) {
  return (prompt) => new Promise((resolve) => {
    const id = crypto.randomUUID();
    pendingManual.set(id, resolve);
    emit({ type: 'manual', id, name, prompt });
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

const room = new Room({
  agents,
  adapters,
  onEvent: emit,
  file: path.join(__dirname, 'transcript.json'),
  redact: redactGeminiKey,
  redactBytes: redactGeminiKeyBytes,
  app: { version: VERSION, updated: UPDATED },
});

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

const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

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
        busy: room.busy,
        mock: MOCK,
        version: VERSION,
        updated: UPDATED,
      });
    }
    if (req.method === 'POST') {
      // Require JSON content type: forces a CORS preflight, so other websites can't trigger this local server.
      if (!(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { error: 'json only' });
      const body = await readBody(req, req.url === '/api/import' ? MAX_BYTES : MB);
      if (req.url === '/api/import') {
        const messages = parseArchive(body, redactGeminiKey);
        // Checked after the body has arrived: a request may have started in the meantime.
        if (room.busy) return json(res, 409, { error: 'The room is busy. Wait for the replies or press Stop, then try again.' });
        try {
          return json(res, 200, { ok: true, ...room.restore(messages) });
        } catch (e) {
          return json(res, 500, { error: `Could not save the files needed to restore, so your chat was not changed (${e.code || 'write error'}).` });
        }
      }
      if (!body || typeof body !== 'object') return json(res, 400, { error: 'invalid request' });
      if (req.url === '/api/export') {
        return json(res, 200, exportChat(body.format, room.messages, room.app, redactGeminiKey));
      }
      if (req.url === '/api/ask') {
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
        room.ask(text, names, Number(body.rounds) || 1, modes).catch(e => emit({ type: 'error', error: redactGeminiKey(e.message) }));
        return json(res, 202, { ok: true, agents: names });
      }
      if (req.url === '/api/stop') {
        room.stop();
        for (const [id, resolve] of pendingManual) { resolve(''); pendingManual.delete(id); }
        return json(res, 200, { ok: true });
      }
      if (req.url === '/api/manual') {
        const resolve = pendingManual.get(body.id);
        if (!resolve) return json(res, 404, { error: 'no such pending prompt' });
        pendingManual.delete(body.id);
        resolve(String(body.text || ''));
        return json(res, 200, { ok: true });
      }
      if (req.url === '/api/clear') {
        if (room.busy) return json(res, 409, { error: 'room is busy' });
        room.clear();
        return json(res, 200, { ok: true });
      }
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, e instanceof ArchiveError ? 400 : e.status || 500, { error: e.message });
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Round Table running at http://127.0.0.1:${port}${MOCK ? '  (MOCK mode: no real agents)' : ''}`);
  for (const a of config.agents.filter(a => !agents.includes(a))) {
    console.log(`${a.name} is off (no key). To enable it, save your Gemini API key in ${geminiKeyFile()} and restart. See README.`);
  }
});
