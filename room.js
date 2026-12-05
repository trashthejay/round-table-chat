// Core logic: shared transcript + turn orchestration. No HTTP, no I/O except optional persistence.
const fs = require('fs');
const path = require('path');
const { writeAtomic, writeBackup, buildJson, isRestorable } = require('./archive');

const MAX_CONTEXT_CHARS = 24000;

class Room {
  // agents: [{name}], adapters: { [name]: async (prompt, { name, signal, mode }) => string }, onEvent(evt), file (optional)
  // redact(text) => text hides secrets before anything is stored, shown or sent to an agent.
  // redactBytes(buffer) => buffer does the same for a file copied as raw bytes.
  // app: { version, updated }, recorded in backups.
  constructor({ agents, adapters, onEvent = () => {}, file = null, redact = s => s, redactBytes = b => b, app = { version: 'unknown', updated: 'unknown' } }) {
    this.app = app;
    this.redactBytes = redactBytes;
    this.loadFailed = false; // true while file holds a transcript we could not read
    this.redact = redact;
    this.abort = null;
    this.agents = agents;
    this.adapters = adapters;
    this.onEvent = onEvent;
    this.file = file;
    this.messages = [];
    this.stopped = false;
    this.busy = false;
    this.nextId = 1;
    if (file && fs.existsSync(file)) {
      try {
        this.messages = JSON.parse(fs.readFileSync(file, 'utf8')).map(m => ({ ...m, text: redact(m.text) }));
        this.nextId = this.messages.reduce((m, x) => Math.max(m, x.id), 0) + 1;
      } catch { this.loadFailed = true; /* start fresh on a corrupt file */ }
    }
  }

  add(author, role, text) {
    const msg = { id: this.nextId++, author, role, text: this.redact(text), ts: Date.now() };
    this.messages.push(msg);
    this.save(this.messages);
    this.onEvent({ type: 'message', message: msg });
    return msg;
  }

  buildPrompt(name) {
    const others = this.agents.map(a => a.name).filter(n => n !== name);
    let body = this.messages
      .filter(m => m.role !== 'system')
      .map(m => `[${m.author}]: ${this.redact(m.text)}`)
      .join('\n\n');
    if (body.length > MAX_CONTEXT_CHARS) body = '(earlier messages omitted)\n' + body.slice(-MAX_CONTEXT_CHARS);
    return [
      `You are ${name}, one participant in a shared room with the user and these other AI agents: ${others.join(', ') || '(none)'}.`,
      `Everyone sees the full transcript below. Reply ONLY as ${name}, without prefixing your name.`,
      `Build on, correct, or respectfully challenge what others said. Be concise and do not repeat points already made.`,
      '',
      '--- TRANSCRIPT ---',
      body,
      '--- END TRANSCRIPT ---',
      '',
      `Now write ${name}'s next message.`,
    ].join('\n');
  }

  // The prompt is built synchronously, so parallel turns all see the same snapshot.
  async turn(name, mode = 'normal') {
    const prompt = this.buildPrompt(name);
    this.onEvent({ type: 'typing', name, on: true });
    try {
      const text = await this.adapters[name](prompt, { name, signal: this.abort?.signal, mode });
      if (text && text.trim() && !this.stopped) this.add(name, 'agent', text.trim());
    } catch (e) {
      // AbortError means the user pressed Stop, which is not a failure.
      if (e.name !== 'AbortError') this.add('system', 'system', `${name} failed: ${e.message}`);
    } finally {
      this.onEvent({ type: 'typing', name, on: false });
    }
  }

  // names: agents in the room; rounds: round 1 is parallel, later rounds are sequential and see everything.
  // modes: { [name]: mode id }, fixed for the whole request; agents not listed use "normal".
  async ask(text, names, rounds = 1, modes = {}) {
    if (this.busy) throw new Error('Room is busy');
    this.busy = true;
    this.stopped = false;
    this.abort = new AbortController();
    try {
      this.add('You', 'user', text);
      const turn = n => this.turn(n, Object.hasOwn(modes, n) ? modes[n] : 'normal');
      const maxRounds = Math.min(Math.max(rounds, 1), 5); // hard cap against runaway loops
      for (let r = 0; r < maxRounds && !this.stopped; r++) {
        if (r === 0) await Promise.all(names.map(turn));
        else for (const n of names) { if (this.stopped) break; await turn(n); }
      }
    } finally {
      this.busy = false;
      this.onEvent({ type: 'idle' });
    }
  }

  stop() {
    this.stopped = true;
    this.abort?.abort();
  }

  save(messages) {
    if (!this.file) return;
    writeAtomic(this.file, JSON.stringify(messages, null, 2));
    this.loadFailed = false;
  }

  clear() {
    this.save([]);
    this.messages = [];
    this.onEvent({ type: 'cleared' });
  }

  // Copies what is about to be replaced into chat-backups/. Returns { name, restorable }, or null if there was nothing.
  backup() {
    if (!this.file) return null;
    const dir = path.join(path.dirname(this.file), 'chat-backups');
    // An unreadable transcript is copied byte for byte (apart from a secret), since it is not in memory.
    if (this.loadFailed && fs.existsSync(this.file)) {
      return { name: writeBackup(dir, this.redactBytes(fs.readFileSync(this.file))), restorable: false };
    }
    if (!this.messages.length) return null;
    const content = buildJson(this.messages, this.app, this.redact);
    return { name: writeBackup(dir, content), restorable: isRestorable(content, this.redact) };
  }

  // Replaces the chat with messages already checked by parseArchive. Synchronous, so nothing can interleave.
  // If the backup or the write fails it throws and the chat stays as it was.
  restore(messages) {
    if (this.busy) throw new Error('Room is busy');
    const backup = this.backup();
    this.save(messages);
    this.messages = messages;
    this.nextId = messages.length + 1;
    this.onEvent({ type: 'restored', messages });
    return { count: messages.length, backup: backup?.name ?? null, backupRestorable: backup?.restorable ?? null };
  }
}

module.exports = { Room };
