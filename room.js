// Core logic: the active chat + turn orchestration. No HTTP. Chats are kept by a ChatStore (optional).
// One chat is active at a time; switching loads another chat's messages into the room.
const { MAX_TOTAL, ChatError, makeId, deriveTitle, cleanTitle, limitTitle, FALLBACK_TITLE } = require('./chats');

const MAX_CONTEXT_CHARS = 24000;
const TOO_MANY = `There are already ${MAX_TOTAL} chats. Delete some before adding more.`;
const BUSY = 'The room is busy. Wait for the replies or press Stop, then try again.';

// Message text cannot imitate the transcript's own structure: a line that looks like a speaker label
// ("[Name]: ...") or the end marker is indented by two spaces and its first bracket or dash is escaped.
function quoteText(text) {
  return String(text).replace(/^([ \t]*)(\[(?=[^\n]*\]:)|-{3}[ \t]*(?:END )?TRANSCRIPT)/gim, (_, sp, tok) => `  ${sp}\\${tok}`);
}

class Room {
  // agents: [{name}], adapters: { [name]: async (prompt, { name, signal, mode, chatId }) => string }, onEvent(evt)
  // store: ChatStore or null (then nothing is saved). redact(text) => text hides secrets before anything is stored,
  // shown or sent to an agent. isPasting() => true while a manual reply is pending.
  // app: { version, updated }, recorded in backups.
  constructor({ agents, adapters, onEvent = () => {}, store = null, redact = s => s, isPasting = () => false, app = { version: 'unknown', updated: 'unknown' } }) {
    this.app = app;
    this.redact = redact;
    this.abort = null;
    this.agents = agents;
    this.adapters = adapters;
    this.onEvent = onEvent;
    this.store = store;
    this.isPasting = isPasting;
    this.stopped = false;
    this.busy = false;
    this.draft();
    const newest = store?.list().find(c => !c.unreadable);
    if (newest) this.load(newest.id);
  }

  // Starts an empty chat that lives only in memory until its first message.
  draft() {
    this.activeId = this.store ? this.store.newId() : makeId();
    this.messages = [];
    this.nextId = 1;
    this.meta = null; // { title, createdAt, updatedAt } once the chat has a file
    this.persisted = false;
    this.draftAt = Date.now();
  }

  load(id) {
    const chat = this.store.read(id);
    this.activeId = id;
    this.messages = chat.messages;
    this.nextId = chat.messages.reduce((m, x) => Math.max(m, x.id), 0) + 1;
    this.meta = { title: chat.title, createdAt: chat.createdAt, updatedAt: chat.updatedAt };
    this.persisted = true;
  }

  get canSwitch() { return !this.busy && !this.isPasting(); }

  requireSwitch() {
    if (this.busy) throw new ChatError(409, BUSY);
    if (this.isPasting()) throw new ChatError(409, 'A pasted reply is still waiting. Send or skip it first.');
  }

  // The chat list for the page: the unsaved draft first, then saved chats newest first.
  chats() {
    const list = this.store ? this.store.list() : [];
    if (!this.persisted) {
      list.unshift({ id: this.activeId, title: FALLBACK_TITLE, createdAt: this.draftAt, updatedAt: this.draftAt, messageCount: 0, unreadable: false, draft: true });
    }
    return list;
  }

  changed() { this.onEvent({ type: 'chat-changed', activeId: this.activeId, chats: this.chats() }); }
  listChanged() { this.onEvent({ type: 'chats', chats: this.chats() }); }

  // A first message would make a new chat file: refused at the limit.
  requireRoomForAsk() {
    if (this.store && !this.persisted && this.store.count() >= MAX_TOTAL) throw new ChatError(409, TOO_MANY);
  }

  // Opens a fresh chat. If the open chat is already an empty draft, nothing changes.
  newChat() {
    this.requireSwitch();
    if (this.persisted || this.messages.length) {
      if (this.store && this.store.count() >= MAX_TOTAL) throw new ChatError(409, TOO_MANY);
      this.draft();
      this.changed();
    }
  }

  select(id) {
    this.requireSwitch();
    if (id === this.activeId) return;
    this.load(id); // 404 if unknown, 409 if unreadable; the open chat stays as it was
    this.changed();
  }

  // Deletes a chat. The open chat can only go while idle; another chat can go at any time.
  remove(id) {
    if (id === this.activeId) {
      this.requireSwitch();
      if (this.persisted) this.store.remove(id);
      const next = this.store?.list().find(c => !c.unreadable);
      try {
        if (next) this.load(next.id); else this.draft();
      } catch { this.draft(); } // the next chat could not be read: start a fresh one instead
      this.changed();
      return;
    }
    const s = this.store?.summary(id);
    if (!s) throw new ChatError(404, 'That chat does not exist.');
    if (s.unreadable) throw new ChatError(409, 'That chat could not be read, so it was left as it is.');
    this.store.remove(id);
    this.listChanged();
  }

  rename(id, title) {
    const clean = cleanTitle(title, this.redact);
    if (!clean) throw new ChatError(400, 'A chat name must be 1 to 80 characters.');
    if (id === this.activeId && !this.persisted) throw new ChatError(409, 'Send a message first, then rename the chat.');
    const s = this.store?.summary(id);
    if (!s) throw new ChatError(404, 'That chat does not exist.');
    if (s.unreadable) throw new ChatError(409, 'That chat could not be read, so it was left as it is.');
    // The open chat is written from memory, others are read, changed and written in one step.
    const chat = id === this.activeId ? { id, ...this.meta, messages: this.messages } : this.store.read(id);
    chat.title = clean;
    if (!this.store.save(chat, { kind: 'rename' })) throw new ChatError(404, 'That chat does not exist.');
    if (id === this.activeId) this.meta.title = clean;
    this.listChanged();
  }

  // A chat's content for download or backup: the open chat from memory, others from their file.
  get(id) {
    if (id === this.activeId) {
      if (!this.persisted) throw new ChatError(400, 'There is nothing to download yet.');
      return { id, ...this.meta, messages: this.messages };
    }
    return this.store.read(id);
  }

  // Every readable chat that has messages, for a backup.
  everyChat() {
    const out = [];
    for (const c of this.chats()) {
      if (c.unreadable || c.draft || !c.messageCount) continue;
      try { out.push(this.get(c.id)); } catch { /* removed or damaged a moment ago */ }
    }
    return out;
  }

  // Creates new chats (new ids) from entries already checked by parseImport. All or nothing.
  // The open chat is not touched, so this is safe while the room is busy.
  importChats(entries) {
    const made = [];
    if (this.store.count() + entries.length > MAX_TOTAL) throw new ChatError(409, TOO_MANY);
    try {
      for (const e of entries) {
        const title = (e.title && limitTitle(e.title, this.redact)) || deriveTitle(e.messages, this.redact);
        const chat = { id: this.store.newId(), title, createdAt: e.createdAt, updatedAt: e.updatedAt, messages: e.messages };
        this.store.save(chat, { create: true });
        made.push(chat);
      }
    } catch (e) {
      for (const c of made) { try { this.store.remove(c.id); } catch { /* nothing more can be done */ } }
      throw e;
    }
    this.listChanged();
    return made.map(c => ({ id: c.id, title: c.title, messageCount: c.messages.length }));
  }

  // chatId: the chat the message belongs to. If it is no longer the open chat, nothing is stored or shown,
  // so a late reply can never land in another chat. A missing file is never made again.
  add(chatId, author, role, text) {
    if (chatId !== this.activeId) return null;
    const msg = { id: this.nextId++, author, role, text: this.redact(text), ts: Date.now() };
    this.messages.push(msg);
    if (this.store) {
      const now = Date.now();
      const first = !this.persisted;
      if (first) this.meta = { title: deriveTitle(this.messages, this.redact), createdAt: now, updatedAt: now };
      this.meta.updatedAt = now;
      const saved = this.store.save({ id: chatId, ...this.meta, messages: this.messages }, { create: first });
      if (first) this.persisted = true;
      this.onEvent({ type: 'message', chatId, message: msg });
      if (saved) this.listChanged();
      return msg;
    }
    this.onEvent({ type: 'message', chatId, message: msg });
    return msg;
  }

  buildPrompt(name) {
    const others = this.agents.map(a => a.name).filter(n => n !== name);
    let body = this.messages
      .filter(m => m.role !== 'system')
      .map(m => `[${m.author}]: ${quoteText(this.redact(m.text))}`)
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
  async turn(chatId, name, mode = 'normal') {
    if (chatId !== this.activeId) return; // the chat was closed: never send another chat's messages
    const prompt = this.buildPrompt(name);
    this.onEvent({ type: 'typing', chatId, name, on: true });
    try {
      const text = await this.adapters[name](prompt, { name, signal: this.abort?.signal, mode, chatId });
      if (text && text.trim() && !this.stopped) this.add(chatId, name, 'agent', text.trim());
    } catch (e) {
      // AbortError means the user pressed Stop, which is not a failure.
      if (e.name !== 'AbortError') this.add(chatId, 'system', 'system', `${name} failed: ${e.message}`);
    } finally {
      this.onEvent({ type: 'typing', chatId, name, on: false });
    }
  }

  // names: agents in the room; rounds: round 1 is parallel, later rounds are sequential and see everything.
  // modes: { [name]: mode id }, fixed for the whole request; agents not listed use "normal".
  async ask(text, names, rounds = 1, modes = {}) {
    if (this.busy) throw new Error('Room is busy');
    const chatId = this.activeId;
    this.busy = true;
    this.stopped = false;
    this.abort = new AbortController();
    try {
      this.add(chatId, 'You', 'user', text);
      const turn = n => this.turn(chatId, n, Object.hasOwn(modes, n) ? modes[n] : 'normal');
      const maxRounds = Math.min(Math.max(rounds, 1), 5); // hard cap against runaway loops
      for (let r = 0; r < maxRounds && !this.stopped; r++) {
        if (r === 0) await Promise.all(names.map(turn));
        else for (const n of names) { if (this.stopped) break; await turn(n); }
      }
    } finally {
      this.busy = false;
      this.onEvent({ type: 'idle', chatId });
    }
  }

  stop() {
    this.stopped = true;
    this.abort?.abort();
  }
}

module.exports = { Room };
