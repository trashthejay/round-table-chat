// Shared rules for the cloud database address. No dependencies on the network.
// https only, host ends with .turso.io, libsql:// becomes https://, no user info, no port, no path, query or fragment.
// allowTestHttp additionally allows http://127.0.0.1:<port> (tests only; callers must never enable it from a config file).
const { BackupError } = require('./backup-crypto');

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.turso\.io$/;
const bad = why => new BackupError('BAD_REQUEST', `That database address is not allowed: ${why}.`);

// Returns the normalised origin (for example "https://my-db-me.turso.io") or throws BackupError('BAD_REQUEST').
function validateTursoUrl(input, { allowTestHttp = false } = {}) {
  if (typeof input !== 'string') throw bad('it is empty');
  let s = input.trim();
  if (!s) throw bad('it is empty');
  if (s.length > 300 || /[\s\\\u0000-\u001f]/.test(s)) throw bad('it contains characters that are not allowed');
  if (/^libsql:\/\//i.test(s)) s = 'https://' + s.slice('libsql://'.length);
  if (/[?#@]/.test(s)) throw bad('it must be just the address, with no extra parts');
  let u;
  try { u = new URL(s); } catch { throw bad('it is not a web address'); }
  if (u.username || u.password) throw bad('it must not contain a user name or password');
  if (u.pathname !== '/' && u.pathname !== '') throw bad('it must not have a path');
  if (u.search || u.hash) throw bad('it must be just the address, with no extra parts');
  if (u.protocol === 'http:') {
    if (allowTestHttp && u.hostname === '127.0.0.1' && /^\d{1,5}$/.test(u.port)) return `http://127.0.0.1:${u.port}`;
    throw bad('it must start with https:// or libsql://');
  }
  if (u.protocol !== 'https:') throw bad('it must start with https:// or libsql://');
  if (u.port || /^https:\/\/[^/]*:/.test(s)) throw bad('it must not have a port number');
  const host = u.hostname.toLowerCase();
  if (!HOST.test(host)) throw bad('the host must end in .turso.io');
  return `https://${host}`;
}

module.exports = { validateTursoUrl };
