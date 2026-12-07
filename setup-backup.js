#!/usr/bin/env node
// Interactive setup for cloud backup: asks for the database address and token, writes a private config file.
// The token is typed hidden and is never printed. Run: node setup-backup.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { validateTursoUrl } = require('./turso-url');

const configFile = () => process.env.RTC_TURSO_FILE || path.join(os.homedir(), '.config', 'round-table', 'turso.json');

// Input that arrives in one piece (a pipe with both answers) must still feed two questions, so what was read
// but not used yet is kept per input stream.
const pending = new WeakMap();
const inputState = input => { if (!pending.has(input)) pending.set(input, { buf: '', ended: false, skipLF: false }); return pending.get(input); };

const eofError = () => Object.assign(new Error('The input ended before an answer was given.'), { code: 'EOF' });

// Reads one line. hidden: nothing typed is written to output (raw mode when input is a terminal).
// Visible answers are not echoed by this code: a terminal shows what is typed itself, and a pipe needs no echo.
function ask(question, { input = process.stdin, output = process.stdout, hidden = false } = {}) {
  return new Promise((resolve, reject) => {
    output.write(question);
    const st = inputState(input);
    if (typeof input.setEncoding === 'function') input.setEncoding('utf8');
    const raw = hidden && input.isTTY && typeof input.setRawMode === 'function';
    let acc = '';
    let finished = false;
    const done = (err, value) => {
      if (finished) return;
      finished = true;
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      if (raw) { input.setRawMode(false); output.write('\n'); } // raw mode shows nothing, so the line break is ours
      input.pause();
      err ? reject(err) : resolve(value);
    };
    const consume = () => {
      while (st.buf.length && !finished) {
        const ch = st.buf[0];
        st.buf = st.buf.slice(1);
        if (st.skipLF) { st.skipLF = false; if (ch === '\n') continue; }
        if (ch === '\u0003') return done(new Error('Cancelled.'));
        if (ch === '\u0004' && raw) return done(acc ? null : eofError(), acc); // Ctrl-D in raw mode: end of input
        if (ch === '\r' || ch === '\n') { st.skipLF = ch === '\r'; return done(null, acc); }
        if (ch === '\u007f' || ch === '\b') { acc = acc.slice(0, -1); continue; }
        acc += ch;
      }
      if (!finished && st.ended) done(acc ? null : eofError(), acc);
    };
    const onData = chunk => { st.buf += String(chunk); consume(); };
    const onEnd = () => { st.ended = true; consume(); };
    if (raw) input.setRawMode(true);
    input.on('data', onData);
    input.on('end', onEnd);
    input.resume();
    consume();
  });
}

function validateToken(t) {
  const s = typeof t === 'string' ? t.trim() : '';
  if (!s) throw new Error('The token is empty.');
  if (s.length > 4096 || /[\s\u0000-\u001f]/.test(s)) throw new Error('The token contains characters that are not allowed.');
  return s;
}

function writeConfig(file, { url, token }) {
  const dir = path.dirname(file);
  const fresh = !fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fresh) { try { fs.chmodSync(dir, 0o700); } catch { /* not ours */ } }
  const tmp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ url, token }) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* not created or already moved */ }
    throw e;
  }
}

async function main(io = {}) {
  const out = io.output || process.stdout;
  out.write('Round Table cloud backup setup\n\nYou need a free Turso database (turso.tech). Paste its address and a token that can write to it.\nYour chats are encrypted on this Mac before they are sent.\n\n');
  let url;
  for (;;) {
    try { url = validateTursoUrl(await ask('Database address (looks like libsql://name-you.turso.io): ', io)); break; }
    catch (e) {
      if (e.code !== 'BAD_REQUEST') throw e;
      out.write(`${e.message}\n`);
      // Typing in a terminal gets another go; a pipe or file has no one to ask again, so that is a failure (exit 1).
      if (io.once || !(io.input || process.stdin).isTTY) throw e;
    }
  }
  const token = validateToken(await ask('Token (typing is hidden): ', { ...io, hidden: true }));
  const file = io.file || configFile();
  writeConfig(file, { url, token });
  out.write(`\nSaved to ${file} (only you can read it).\n\nNext steps:\n  1. Restart Round Table.\n  2. Open Backup in the left list and turn on encrypted backup.\n  3. Save the recovery code it shows you somewhere outside this Mac, like a password manager. Without it your backups cannot be opened on a new Mac.\n`);
}

if (require.main === module) main().catch(e => { process.stderr.write(`${e.message}\n`); process.exit(1); });

module.exports = { ask, validateToken, writeConfig, configFile, main };
