// The chat list on disk: one file per chat in a private folder. No HTTP.
// Every write is synchronous (a temporary file, then a rename), so two writes to the same chat can never interleave.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeAtomic, isTime, isObject, ROLES, validAuthor } = require('./archive');

const ID = /^c_[0-9a-f]{16}$/;
const FILE = /^(c_[0-9a-f]{16})\.json$/;
const TITLE_CUT = 60;
const TITLE_MAX = 80;
const MAX_TOTAL = 1000;
const FALLBACK_TITLE = 'New chat';

class ChatError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

const isId = id => typeof id === 'string' && ID.test(id);
const makeId = () => `c_${crypto.randomBytes(8).toString('hex')}`;

// Plain text for a title: line breaks and tabs become spaces, other control characters and
// direction overrides are removed, runs of spaces collapse. HTML is kept as literal text (the page escapes it).
const cleanText = s => String(s)
  .replace(/[\t\n\r\u2028\u2029]/g, ' ')
  .replace(/[\p{Cc}‪-‮⁦-⁩]/gu, '')
  .replace(/\s+/g, ' ')
  .trim();

// First user message, cut at 60 characters (whole code points, never half an emoji) with an ellipsis.
function deriveTitle(messages, redact = s => s) {
  const first = messages.find(m => m.role === 'user');
  const text = first ? cleanText(redact(first.text)) : '';
  const chars = Array.from(text);
  if (!chars.length) return FALLBACK_TITLE;
  return chars.length > TITLE_CUT ? `${chars.slice(0, TITLE_CUT).join('')}…` : text;
}

// A title typed by the user: 1..80 characters after cleaning. Returns null if it is not allowed.
function cleanTitle(s, redact = x => x) {
  if (typeof s !== 'string') return null;
  const t = cleanText(redact(s));
  const n = Array.from(t).length;
  return n >= 1 && n <= TITLE_MAX ? t : null;
}

// Cuts a title that is already clean to the maximum length (used for titles from an imported file).
function limitTitle(s, redact = x => x) {
  const t = cleanText(redact(s));
  const chars = Array.from(t);
  return chars.length > TITLE_MAX ? chars.slice(0, TITLE_MAX).join('') : t;
}

// Reads a chat file's text. Throws if anything is not as written by this app.
function parseChatFile(raw, id, redact) {
  const d = JSON.parse(raw);
  const ok = isObject(d) && d.id === id && typeof d.title === 'string' && isTime(d.createdAt) && isTime(d.updatedAt)
    && Array.isArray(d.messages)
    && d.messages.every(m => isObject(m) && Number.isSafeInteger(m.id) && m.id > 0 && ROLES.includes(m.role)
      && typeof m.author === 'string' && validAuthor(m.role, m.author, redact) && typeof m.text === 'string' && isTime(m.ts));
  if (!ok) throw new Error('not a chat file');
  return {
    id, title: redact(d.title), createdAt: d.createdAt, updatedAt: d.updatedAt,
    messages: d.messages.map(m => ({ id: m.id, author: redact(m.author), role: m.role, text: redact(m.text), ts: m.ts })),
  };
}

class ChatStore {
  constructor(dir, redact = s => s) {
    this.dir = path.resolve(dir);
    this.redact = redact;
    this.cache = new Map(); // id -> { key, summary }
    this.listeners = new Set();
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(this.dir, 0o700); } catch { /* not ours to change */ }
  }

  // Tells fn({ chatId, kind: 'save'|'delete'|'rename' }) after each successful write or delete. Returns an unsubscribe function.
  // fn is never awaited and can never break a save: errors (also from a returned promise) are swallowed.
  onChange(fn) {
    if (typeof fn !== 'function') return () => {};
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  emit(chatId, kind) {
    for (const fn of [...this.listeners]) {
      try {
        const r = fn({ chatId, kind });
        if (r && typeof r.then === 'function') r.then(undefined, () => {});
      } catch { /* a listener must never break a chat write */ }
    }
  }

  // The only place a path is made: the id must have the exact shape, and the result must be directly inside the folder.
  file(id) {
    if (!isId(id)) throw new ChatError(404, 'That chat does not exist.');
    const file = path.resolve(this.dir, `${id}.json`);
    if (path.dirname(file) !== this.dir) throw new ChatError(404, 'That chat does not exist.');
    return file;
  }

  // How many chat files there are (readable or not).
  count() {
    try { return fs.readdirSync(this.dir).filter(n => FILE.test(n)).length; } catch { return 0; }
  }

  newId() {
    for (;;) {
      const id = makeId();
      if (!fs.existsSync(this.file(id))) return id;
    }
  }

  // Summary of one file, or null if there is none. A file that cannot be read is reported as unreadable.
  summary(id) {
    const file = this.file(id);
    let st;
    try { st = fs.lstatSync(file); } catch { return null; }
    const key = `${st.ino}:${st.size}:${st.mtimeMs}`;
    const hit = this.cache.get(id);
    if (hit && hit.key === key) return hit.summary;
    let summary;
    try {
      if (!st.isFile()) throw new Error('not a regular file'); // a link could point outside the folder
      const c = parseChatFile(fs.readFileSync(file, 'utf8'), id, this.redact);
      summary = { id, title: c.title || FALLBACK_TITLE, createdAt: c.createdAt, updatedAt: c.updatedAt, messageCount: c.messages.length, unreadable: false };
    } catch {
      summary = { id, title: 'Unreadable chat', createdAt: st.mtimeMs, updatedAt: st.mtimeMs, messageCount: 0, unreadable: true };
    }
    this.cache.set(id, { key, summary });
    return summary;
  }

  // Every chat file, newest first. Unreadable ones are included and flagged.
  list() {
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { /* the folder is created again on the next write */ }
    const out = [];
    const seen = new Set();
    for (const name of names) {
      const m = FILE.exec(name);
      if (!m) continue;
      const s = this.summary(m[1]);
      if (!s) continue;
      seen.add(s.id);
      out.push(s.unreadable ? { ...s } : { ...s, title: this.redact(s.title) });
    }
    for (const id of this.cache.keys()) if (!seen.has(id)) this.cache.delete(id);
    return out.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1));
  }

  // 404 if there is no such chat, 409 if its file cannot be read.
  read(id) {
    const file = this.file(id);
    let st;
    try { st = fs.lstatSync(file); } catch { throw new ChatError(404, 'That chat does not exist.'); }
    try {
      if (!st.isFile()) throw new Error('not a regular file');
      return parseChatFile(fs.readFileSync(file, 'utf8'), id, this.redact);
    } catch {
      throw new ChatError(409, 'That chat could not be read, so it was left as it is.');
    }
  }

  // Saves a chat. A new file is made only when create is true and the name is free; an existing file is never
  // replaced by a "create", and a file that has gone is never made again by an ordinary save (returns false).
  save(chat, { create = false, kind = 'save' } = {}) {
    const file = this.file(chat.id);
    let exists = false;
    try {
      if (!fs.lstatSync(file).isFile()) throw new ChatError(409, 'That chat could not be written, so it was left as it is.');
      exists = true;
    } catch (e) {
      if (e instanceof ChatError) throw e;
      if (e.code !== 'ENOENT') throw e;
    }
    if (create && exists) throw new ChatError(409, 'A chat with that name already exists.');
    if (!create && !exists) return false;
    const r = this.redact;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeAtomic(file, JSON.stringify({
      id: chat.id, title: r(chat.title), createdAt: chat.createdAt, updatedAt: chat.updatedAt,
      messages: chat.messages.map(m => ({ id: m.id, author: r(m.author), role: m.role, text: r(m.text), ts: isTime(m.ts) ? m.ts : 0 })),
    }, null, 2));
    this.emit(chat.id, kind === 'rename' ? 'rename' : 'save');
    return true;
  }

  remove(id) {
    const file = this.file(id);
    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}.tmp`, { force: true });
    this.cache.delete(id);
    this.emit(id, 'delete');
  }

  // Moves an old transcript.json into the chat list, once. Returns a notice for the page, or null.
  // The old file is renamed only after the new chat has been written and read back identically.
  // Any failure leaves transcript.json as it was, so the next start tries again.
  migrate(transcript) {
    if (!fs.existsSync(transcript)) return null;
    if (fs.readdirSync(this.dir).some(n => FILE.test(n))) return null; // chats already exist
    const migrated = path.join(path.dirname(transcript), 'transcript.migrated.json');
    const cannot = 'Your earlier chat (transcript.json) could not be moved into the chat list. It was left as it is.';
    if (fs.existsSync(migrated)) return `${cannot} A file named transcript.migrated.json is already in the way.`;
    let st, list;
    try {
      st = fs.statSync(transcript);
      if (!st.isFile()) throw new Error('not a file');
      list = JSON.parse(fs.readFileSync(transcript, 'utf8'));
      if (!Array.isArray(list) || !list.every(m => isObject(m) && ROLES.includes(m.role) && typeof m.author === 'string' && typeof m.text === 'string')) {
        throw new Error('not a transcript');
      }
    } catch {
      return 'Your earlier chat (transcript.json) could not be read, so it was not moved into the chat list. It was left as it is.';
    }
    if (!list.length) return null;
    const messages = list.map((m, i) => ({
      id: i + 1, author: this.redact(m.author), role: m.role, text: this.redact(m.text), ts: isTime(m.ts) ? m.ts : 0,
    }));
    const chat = {
      id: this.newId(), title: deriveTitle(messages, this.redact),
      createdAt: pickTime(messages[0].ts, st.mtimeMs), updatedAt: pickTime(messages.at(-1).ts, st.mtimeMs), messages,
    };
    let written = false;
    try {
      this.save(chat, { create: true });
      written = true;
      const back = this.read(chat.id);
      if (JSON.stringify(back.messages) !== JSON.stringify(messages) || back.title !== chat.title) throw new Error('read-back differs');
      if (fs.existsSync(migrated)) throw new Error('target appeared');
      fs.renameSync(transcript, migrated);
      return null;
    } catch {
      if (written) { try { this.remove(chat.id); } catch { /* the next start sees the chat and leaves the old file */ } }
      return cannot;
    }
  }
}

const pickTime = (...options) => options.find(t => isTime(t) && t > 0) ?? Date.now();

module.exports = { MAX_TOTAL, ChatStore, ChatError, isId, makeId, deriveTitle, cleanTitle, limitTitle, FALLBACK_TITLE };
