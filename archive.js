// Saving and restoring chats: the file format, its checks, the Markdown copy and safe file writes.
const fs = require('fs');
const os = require('os');
const path = require('path');

const FORMAT = 'round-table-chat';
const FORMAT_VERSION = 1;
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

// The saved JSON format. Only the five known message fields are written.
function buildJson(messages, app, redact, now = new Date()) {
  return JSON.stringify({
    format: FORMAT,
    formatVersion: FORMAT_VERSION,
    app: { name: 'Round Table', version: app.version, updated: app.updated },
    exportedAt: now.toISOString(),
    messages: messages.map(m => ({
      id: m.id, author: redact(m.author), role: m.role, text: redact(m.text), ts: isTime(m.ts) ? m.ts : 0,
    })),
  }, null, 2);
}

const escapeInline = s => s.replace(/</g, '&lt;').replace(/!\[/g, '!\\[');

// A "$$" that starts a line, possibly after list or quote markers.
const MATH_START = /^((?:[ \t>]|(?:[-+*]|\d{1,9}[.)])(?=[ \t]))*)\$\$/;

// Makes a message harmless to a Markdown viewer: outside fenced code, no raw HTML and no images
// (which could contact another website). Follows the CommonMark rules for ``` and ~~~ fences.
// Math blocks are switched off, because in viewers that have them a ``` inside one does not open a code block.
// Inline code is escaped like other text: where a code span starts and ends cannot be told safely line by line.
function safeMarkdown(text) {
  let fence = null; // the marker that opened the current code block
  const lines = text.split(/\r\n|\r|\n/).map(line => {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      return line;
    }
    const open = /^ {0,3}(?:(`{3,})[^`]*|(~{3,})[^]*)$/.exec(line);
    if (open) {
      fence = open[1] || open[2];
      // Without indentation the block cannot belong to a list item, which would end it earlier than we think.
      return line.replace(/^ +/, '');
    }
    return escapeInline(line).replace(MATH_START, '$1\\$\\$');
  });
  if (fence) lines.push(fence);
  return lines.join('\n');
}

function hideHome(s, home = os.homedir()) {
  if (!home || home === path.parse(home).root) return s;
  const literal = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return s.replace(new RegExp(`${literal}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, 'gu'), '~');
}

function buildMarkdown(messages, app, redact, now = new Date()) {
  const when = ts => {
    if (!isTime(ts)) return 'unknown time';
    const d = new Date(ts);
    return `${day(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const parts = [
    '# Round Table chat',
    `Exported: ${when(now.getTime())}`,
    `App version: Round Table ${app.version} (updated ${app.updated})`,
    'This copy is for reading. It cannot be restored; to restore a chat, use the JSON copy.',
  ];
  // Everything is hidden before escaping: a change made afterwards could create a fence and undo the escaping.
  const clean = s => redact(hideHome(redact(s)));
  for (const m of messages) {
    // The author sits inside a heading, where fences mean nothing.
    const author = m.role === 'system' ? 'Notice' : escapeInline(clean(m.author).replace(/[\r\n]+/g, ' '));
    parts.push(`### ${author} · ${when(m.ts)}`, safeMarkdown(clean(m.text)));
  }
  return parts.join('\n\n') + '\n';
}

function exportChat(format, messages, app, redact, now = new Date()) {
  if (format !== 'json' && format !== 'md') throw new ArchiveError('Choose "json" or "md" as the format.');
  if (!messages.length) throw new ArchiveError('There is nothing to save yet.');
  const filename = `round-table-chat-${day(now)}-${pad(now.getHours())}${pad(now.getMinutes())}.${format}`;
  if (format === 'md') return { filename, content: buildMarkdown(messages, app, redact, now), restorable: false };
  const content = buildJson(messages, app, redact, now);
  return { filename, content, restorable: isRestorable(content, redact) };
}

// Whether a saved JSON copy would be accepted again: the size limit and every check a restore makes.
function isRestorable(content, redact) {
  if (Buffer.byteLength(content) > MAX_BYTES) return false;
  try { parseArchive(JSON.parse(content), redact); return true; } catch { return false; }
}

// Checks a parsed chat file and returns clean messages numbered 1..n. Throws on the first problem.
function parseArchive(data, redact) {
  if (!isObject(data) || data.format !== FORMAT) throw new ArchiveError('This is not a Round Table chat file.');
  if (data.formatVersion !== FORMAT_VERSION) {
    if (typeof data.formatVersion === 'number' && data.formatVersion > FORMAT_VERSION) {
      throw new ArchiveError('This chat file was made by a newer version of Round Table. Update the app first.');
    }
    throw new ArchiveError('This chat file has an unknown format version.');
  }
  const list = data.messages;
  if (!Array.isArray(list)) throw new ArchiveError('This chat file has no list of messages.');
  if (!list.length) throw new ArchiveError('This chat file has no messages.');
  if (list.length > MAX_MESSAGES) throw new ArchiveError(`This chat file has more than ${MAX_MESSAGES} messages.`);

  return list.map((m, i) => {
    const check = (ok, problem) => { if (!ok) throw new ArchiveError(`Message ${i + 1} ${problem}.`); };
    check(isObject(m), 'is not a message');
    check(Number.isSafeInteger(m.id) && m.id > 0, 'has an invalid id');
    check(ROLES.includes(m.role), 'has an unknown role');
    const { author } = m;
    if (m.role === 'user') check(author === 'You', 'is from the user but its author is not "You"');
    else if (m.role === 'system') check(author === 'system', 'is a notice but its author is not "system"');
    else {
      check(typeof author === 'string' && AGENT_NAME.test(author)
        && !/\p{Default_Ignorable_Code_Point}/u.test(author) // invisible "letters"
        && !imitatesReserved(author)
        && !Object.getOwnPropertyNames(Object.prototype).includes(author)
        && redact(author) === author, 'has an author name that is not allowed');
    }
    check(typeof m.text === 'string', 'has no text');
    check(isTime(m.ts), 'has an invalid time');
    return { id: i + 1, author, role: m.role, text: redact(m.text), ts: m.ts };
  });
}

// Saves content as a new file in dir and returns its name. Never overwrites or removes older backups.
function writeBackup(dir, content, now = Date.now()) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let t = now; ; t++) { // a name already taken moves on by a millisecond
    const d = new Date(t);
    const name = `before-restore-${day(d)}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}.json`;
    const file = path.join(dir, name);
    let fd;
    try {
      fd = fs.openSync(file, 'wx', 0o600);
    } catch (e) {
      if (e.code === 'EEXIST' && t - now < 1000 && fs.statSync(dir).isDirectory()) continue;
      throw e;
    }
    try {
      fs.writeFileSync(fd, content);
    } catch (e) {
      fs.rmSync(file, { force: true }); // an incomplete file is not a backup
      throw e;
    } finally {
      fs.closeSync(fd);
    }
    return name;
  }
}

module.exports = { ArchiveError, MB, MAX_BYTES, MAX_MESSAGES, writeAtomic, writeBackup, buildJson, isRestorable, safeMarkdown, exportChat, parseArchive };
