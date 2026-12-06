// Saving and restoring chats: the file formats, their checks, the text download and safe file writes.
const fs = require('fs');
const os = require('os');
const path = require('path');

const FORMAT = 'round-table-chat'; // the old single-chat file (v0.6), still accepted
const BACKUP_FORMAT = 'round-table-backup';
const FORMAT_VERSION = 1;
const MAX_CHATS = 200;
const MB = 1024 * 1024;
const MAX_BYTES = 10 * MB; // largest file that can be restored; the page checks the same limit
const MAX_MESSAGES = 10000;
const ROLES = ['user', 'agent', 'system'];
// No control characters, line breaks, square brackets, angle brackets or colons: names go into prompts as "[name]:".
const AGENT_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._()+&'\u2019,\/#-]{0,39}$/u;
const RESERVED = ['you', 'user', 'system'];

// True for names that read as the user or the app: compared after NFKC, without surrounding punctuation or spaces.
function imitatesReserved(name) {
  const plain = name.normalize('NFKC').toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  return RESERVED.includes(plain);
}

class ArchiveError extends Error {}

const pad = (n, width = 2) => String(n).padStart(width, '0');
const day = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const isTime = ts => Number.isFinite(ts) && ts >= 0 && ts <= 8.64e15;
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// Writes through a temporary file in the same folder, so a failure never leaves a half-written file.
function writeAtomic(file, content) {
  let target = file, mode = null;
  try {
    target = fs.realpathSync(file); // keep a symlinked file as a link
    mode = fs.statSync(target).mode & 0o777;
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const tmp = `${target}.tmp`;
  fs.rmSync(tmp, { force: true });
  mode ??= 0o600; // a new chat file is private
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx', mode }); // never more open than the target, even briefly
    fs.chmodSync(tmp, mode); // the umask may have removed some bits
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* the first error matters more */ }
    throw e;
  }
}

function hideHome(s, home = os.homedir()) {
  if (!home || home === path.parse(home).root) return s;
  const literal = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return s.replace(new RegExp(`${literal}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, 'gu'), '~');
}

const when = ts => {
  if (!isTime(ts)) return 'unknown time';
  const d = new Date(ts);
  return `${day(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

// Plain text copy of one chat for reading. The home folder is shown as ~ and a key is hidden.
function buildText(chat, redact, now = new Date()) {
  // Hidden before and after: replacing the home folder could otherwise join the pieces of a key.
  const clean = s => redact(hideHome(redact(s)));
  const parts = [`${clean(chat.title)}\nSaved: ${when(now.getTime())}`];
  for (const m of chat.messages) {
    const author = m.role === 'system' ? 'Notice' : clean(m.author).replace(/[\r\n]+/g, ' ');
    parts.push(`${author}, ${when(m.ts)}\n${clean(m.text)}`);
  }
  return parts.join('\n\n') + '\n';
}

// Letters, digits and dashes only, so the name is safe on any computer.
function downloadName(title, now = new Date()) {
  const safe = title.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '').toLowerCase();
  return `round-table-${safe || 'chat'}-${day(now)}.txt`;
}

// One file with every chat. Chat ids are left out: they are made again when the file is restored.
function buildBackup(chats, app, redact, now = new Date()) {
  const content = JSON.stringify({
    format: BACKUP_FORMAT,
    formatVersion: FORMAT_VERSION,
    app: { name: 'Round Table', version: app.version, updated: app.updated },
    exportedAt: now.toISOString(),
    chats: chats.map(c => ({
      title: redact(c.title), createdAt: c.createdAt, updatedAt: c.updatedAt,
      messages: c.messages.map(m => ({ id: m.id, author: redact(m.author), role: m.role, text: redact(m.text), ts: isTime(m.ts) ? m.ts : 0 })),
    })),
  }, null, 2);
  const filename = `round-table-backup-${day(now)}-${pad(now.getHours())}${pad(now.getMinutes())}.json`;
  return { filename, content, restorable: isRestorable(content, redact) };
}
// Whether a backup would be accepted again: the size limit and every check a restore makes.
function isRestorable(content, redact) {
  if (Buffer.byteLength(content) > MAX_BYTES) return false;
  try { parseImport(JSON.parse(content), redact); return true; } catch { return false; }
}

function checkVersion(data) {
  if (data.formatVersion === FORMAT_VERSION) return;
  if (typeof data.formatVersion === 'number' && data.formatVersion > FORMAT_VERSION) {
    throw new ArchiveError('This file was made by a newer version of Round Table. Update the app first.');
  }
  throw new ArchiveError('This file has an unknown format version.');
}

// The same author rules for imports and for chat files read back from disk.
function validAuthor(role, author, redact) {
  if (role === 'user') return author === 'You';
  if (role === 'system') return author === 'system';
  return typeof author === 'string' && AGENT_NAME.test(author)
    && !/\p{Default_Ignorable_Code_Point}/u.test(author) // invisible "letters"
    && !imitatesReserved(author)
    && !Object.getOwnPropertyNames(Object.prototype).includes(author)
    && redact(author) === author;
}

// Checks a list of messages and returns clean ones numbered 1..n. `where` prefixes the error, e.g. "Chat 2: ".
function parseMessages(list, redact, where = '') {
  if (!Array.isArray(list)) throw new ArchiveError(`${where}This file has no list of messages.`);
  if (!list.length) throw new ArchiveError(`${where}This file has no messages.`);
  if (list.length > MAX_MESSAGES) throw new ArchiveError(`${where}This file has more than ${MAX_MESSAGES} messages.`);
  return list.map((m, i) => {
    const check = (ok, problem) => { if (!ok) throw new ArchiveError(`${where}Message ${i + 1} ${problem}.`); };
    check(isObject(m), 'is not a message');
    check(Number.isSafeInteger(m.id) && m.id > 0, 'has an invalid id');
    check(ROLES.includes(m.role), 'has an unknown role');
    check(validAuthor(m.role, m.author, redact), m.role === 'user' ? 'is from the user but its author is not "You"'
      : m.role === 'system' ? 'is a notice but its author is not "system"' : 'has an author name that is not allowed');
    const { author } = m;
    check(typeof m.text === 'string', 'has no text');
    check(isTime(m.ts), 'has an invalid time');
    return { id: i + 1, author, role: m.role, text: redact(m.text), ts: m.ts };
  });
}

// Checks an old single-chat file (v0.6) and returns its clean messages. Throws on the first problem.
function parseArchive(data, redact) {
  if (!isObject(data) || data.format !== FORMAT) throw new ArchiveError('This is not a Round Table chat file.');
  checkVersion(data);
  return parseMessages(data.messages, redact);
}

// A time from the file if it makes sense, else the first fallback that does, else now.
const pickTime = (...options) => options.find(t => isTime(t) && t > 0) ?? Date.now();

// Checks a backup or an old chat file. Returns [{ title, createdAt, updatedAt, messages }] and
// throws on the first problem, so nothing is created from a file that is only partly good.
// Only the fields read here are used, so unknown or odd keys (such as "__proto__") have no effect.
function parseImport(data, redact) {
  if (isObject(data) && data.format === BACKUP_FORMAT) {
    checkVersion(data);
    const list = data.chats;
    if (!Array.isArray(list)) throw new ArchiveError('This backup has no list of chats.');
    if (!list.length) throw new ArchiveError('This backup has no chats.');
    if (list.length > MAX_CHATS) throw new ArchiveError(`This backup has more than ${MAX_CHATS} chats.`);
    return list.map((c, i) => {
      if (!isObject(c)) throw new ArchiveError(`Chat ${i + 1} is not a chat.`);
      const messages = parseMessages(c.messages, redact, `Chat ${i + 1}: `);
      return {
        title: typeof c.title === 'string' ? c.title : null,
        createdAt: pickTime(c.createdAt, messages[0].ts),
        updatedAt: pickTime(c.updatedAt, messages.at(-1).ts),
        messages,
      };
    });
  }
  const messages = parseArchive(data, redact);
  return [{ title: null, createdAt: pickTime(messages[0].ts), updatedAt: pickTime(messages.at(-1).ts), messages }];
}

module.exports = {
  ArchiveError, MB, MAX_BYTES, MAX_MESSAGES, MAX_CHATS, ROLES, validAuthor, writeAtomic, hideHome, isTime, isObject,
  buildText, downloadName, buildBackup, isRestorable, parseArchive, parseImport,
};
