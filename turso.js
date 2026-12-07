'use strict';
// Minimal Turso (libSQL) HTTP client for encrypted backups. Zero dependencies.
// Speaks the Hrana "v2/pipeline" subset: execute + close, parameterised args only.
// Never puts the token or the full database URL in an error message.

let BackupError;
try {
  ({ BackupError } = require('./backup-crypto.js'));
} catch (_) { /* fall through */ }
if (typeof BackupError !== 'function') {
  BackupError = class BackupError extends Error {
    constructor(code, message) {
      super(message || code);
      this.name = 'BackupError';
      this.code = code;
    }
  };
}

const SMALL_CAP = 5 * 1024 * 1024;
const SNAPSHOT_CAP = 28 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;

// ---------- URL validation ----------

function ownValidate(input) {
  const bad = (why) => new BackupError('BAD_REQUEST', 'That database address is not allowed: ' + why + '.');
  if (typeof input !== 'string') throw bad('it is missing');
  let raw = input.trim();
  if (!raw || raw.length > 300 || /[\s\u0000-\u001f\\]/.test(raw)) throw bad('it is not a valid address');
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)([/?#].*)?$/.exec(raw);
  if (!m) throw bad('it is not a valid address');
  let scheme = m[1].toLowerCase();
  const authority = m[2];
  const rest = m[3] || '';
  if (authority.includes('@')) throw bad('it must not contain a user name or password');
  if (scheme === 'libsql') scheme = 'https';
  if (scheme !== 'https' && scheme !== 'http') throw bad('it must start with https:// or libsql://');
  if (rest && rest !== '/') throw bad('it must not have a path or query');
  const hasPort = /:\d*$/.test(authority);
  const host = authority.replace(/:\d*$/, '').toLowerCase();

  if (scheme === 'http') {
    // Test hook only: plain http to 127.0.0.1 and nothing else.
    if (process.env.RTC_TEST_ALLOW_HTTP !== '1' || host !== '127.0.0.1') {
      throw bad('it must start with https://');
    }
    const pm = /:(\d{1,5})$/.exec(authority);
    if (!pm || Number(pm[1]) < 1 || Number(pm[1]) > 65535) throw bad('invalid port');
    return 'http://127.0.0.1:' + Number(pm[1]);
  }
  if (hasPort) throw bad('it must not include a port');
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.turso\.io$/.test(host)) {
    throw bad('it must be a *.turso.io address');
  }
  return 'https://' + host;
}

let validateTursoUrl = ownValidate;
try {
  const ext = require('./turso-url.js');
  if (ext && typeof ext.validateTursoUrl === 'function') {
    // Shared validator first (test http only via env, never via config), then the built-in
    // rules as a second check (also rejects an explicit :443 that URL parsing would hide).
    validateTursoUrl = (u) => {
      const r = ext.validateTursoUrl(u, { allowTestHttp: process.env.RTC_TEST_ALLOW_HTTP === '1' });
      const origin = String(r).replace(/\/+$/, '');
      if (ownValidate(u) !== origin) throw new BackupError('BAD_REQUEST', 'That database address is not allowed.');
      return origin;
    };
  }
} catch (e) {
  if (e && e.code !== 'MODULE_NOT_FOUND') throw e;
}

// ---------- typed values ----------

function arg(v) {
  if (v === null || v === undefined) return { type: 'null' };
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
    return { type: 'blob', base64: Buffer.from(v).toString('base64') };
  }
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new BackupError('BAD_REQUEST', 'Internal error: bad integer.');
    return { type: 'integer', value: String(v) };
  }
  if (typeof v === 'string') return { type: 'text', value: v };
  throw new BackupError('BAD_REQUEST', 'Internal error: unsupported value.');
}

function cell(c) {
  if (!c || c.type === 'null') return null;
  if (c.type === 'integer') return Number(c.value);
  if (c.type === 'float') return Number(c.value);
  if (c.type === 'blob') return Buffer.from(c.base64 || '', 'base64');
  return c.value;
}

function rowsOf(result) {
  const cols = (result.cols || []).map((c) => c.name);
  return (result.rows || []).map((r) => {
    const o = {};
    cols.forEach((n, i) => { o[n] = cell(r[i]); });
    return o;
  });
}

// ---------- SQL ----------

const SQL = {
  schemaVersion: 'CREATE TABLE IF NOT EXISTS schema_version (version integer NOT NULL)',
  snapshots: 'CREATE TABLE IF NOT EXISTS snapshots (id text PRIMARY KEY, chat_id text NOT NULL, created_at integer NOT NULL, app_version text, plain_hmac text NOT NULL, size integer NOT NULL, envelope text NOT NULL)',
  index: 'CREATE INDEX IF NOT EXISTS snapshots_chat_created ON snapshots (chat_id, created_at)',
  seedVersion: 'INSERT INTO schema_version (version) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM schema_version)',
  insert: 'INSERT OR IGNORE INTO snapshots (id, chat_id, created_at, app_version, plain_hmac, size, envelope) VALUES (?, ?, ?, ?, ?, ?, ?)',
  listFirst: 'SELECT id, chat_id, created_at, app_version, plain_hmac, size FROM snapshots ORDER BY created_at DESC, id DESC LIMIT ?',
  listAfter: 'SELECT id, chat_id, created_at, app_version, plain_hmac, size FROM snapshots WHERE created_at < ? OR (created_at = ? AND id < ?) ORDER BY created_at DESC, id DESC LIMIT ?',
  get: 'SELECT id, chat_id, created_at, app_version, plain_hmac, size, envelope FROM snapshots WHERE id = ?',
  stats: 'SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS total_bytes FROM snapshots',
};
const SCHEMA_VERSION = 1;

// ---------- client ----------

function createClient(opts) {
  opts = opts || {};
  const origin = validateTursoUrl(opts.url);
  const token = opts.token;
  if (typeof token !== 'string' || !token || /[\r\n\u0000]/.test(token)) {
    throw new BackupError('AUTH', 'The database token is missing or invalid.');
  }
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
  const smallCap = (opts.limits && opts.limits.small) || SMALL_CAP;
  const snapCap = (opts.limits && opts.limits.snapshot) || SNAPSHOT_CAP;

  const tooLarge = () => new BackupError('TOO_LARGE', 'The cloud database sent back more data than allowed.');

  async function readCapped(res, cap) {
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > cap) {
      try { await res.body.cancel(); } catch (_) {}
      throw tooLarge();
    }
    if (!res.body) return Buffer.alloc(0);
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        try { await reader.cancel(); } catch (_) {}
        throw tooLarge();
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return Buffer.concat(chunks, total);
  }

  function scrub(s) {
    let out = String(s == null ? '' : s).slice(0, 200);
    if (token) out = out.split(token).join('[redacted]');
    out = out.split(origin).join('[database]');
    return out;
  }

  // statements: [{sql, args}], returns array of results (one per statement)
  async function pipeline(statements, cap) {
    const body = JSON.stringify({
      requests: statements
        .map((s) => ({ type: 'execute', stmt: { sql: s.sql, args: (s.args || []).map(arg) } }))
        .concat([{ type: 'close' }]),
    });
    let res;
    let buf;
    try {
      res = await fetchImpl(origin + '/v2/pipeline', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 401 || res.status === 403) {
        try { await res.body.cancel(); } catch (_) {}
        throw new BackupError('AUTH', 'The cloud database refused the token.');
      }
      if (!res.ok) {
        try { await res.body.cancel(); } catch (_) {}
        if (res.status >= 500 || res.status === 429 || res.status === 408) {
          const err = new BackupError('NET', 'The cloud database had a problem (HTTP ' + res.status + ').');
          err.http = res.status; // lets callers tell "Turso had a problem" from "no connection"
          throw err;
        }
        throw new BackupError('BAD_REQUEST', 'The cloud database rejected the request (HTTP ' + res.status + ').');
      }
      buf = await readCapped(res, cap);
    } catch (e) {
      if (e instanceof BackupError || (e && e.name === 'BackupError')) throw e;
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
        throw new BackupError('NET', 'The cloud database took too long to answer.');
      }
      throw new BackupError('NET', 'Could not reach the cloud database.');
    }
    let json;
    try { json = JSON.parse(buf.toString('utf8')); } catch (_) {
      throw new BackupError('BAD_REQUEST', 'The cloud database sent an unreadable answer.');
    }
    const results = json && json.results;
    if (!Array.isArray(results) || results.length < statements.length) {
      throw new BackupError('BAD_REQUEST', 'The cloud database sent an unexpected answer.');
    }
    const out = [];
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (!r || r.type === 'error') {
        const msg = r && r.error && r.error.message;
        throw new BackupError('BAD_REQUEST', 'The cloud database reported an error' + (msg ? ': ' + scrub(msg) : '.'));
      }
      if (i < statements.length) {
        const result = r.response && r.response.result;
        if (!result) throw new BackupError('BAD_REQUEST', 'The cloud database sent an unexpected answer.');
        out.push(result);
      }
    }
    return out;
  }

  const str = (v, name) => {
    if (typeof v !== 'string' || !v) throw new BackupError('BAD_REQUEST', 'Missing ' + name + '.');
    return v;
  };
  const int = (v, name) => {
    if (!Number.isSafeInteger(v) || v < 0) throw new BackupError('BAD_REQUEST', 'Bad ' + name + '.');
    return v;
  };

  function mapRow(r, withEnvelope) {
    const o = {
      id: r.id, chatId: r.chat_id, createdAt: r.created_at,
      appVersion: r.app_version, plainHmac: r.plain_hmac, size: r.size,
    };
    if (withEnvelope) {
      try { o.envelope = JSON.parse(r.envelope); } catch (_) {
        throw new BackupError('BAD_REQUEST', 'A stored snapshot is unreadable.');
      }
    }
    return o;
  }

  // The schema is created once per run. If the database is wiped while the app runs, the next operation fails with a
  // schema error: create the schema again once and retry that operation once.
  const schemaError = (e) => e instanceof BackupError && e.code === 'BAD_REQUEST' && /no such (table|column|index)|schema/i.test(e.message);
  const retrying = (fn) => async (...a) => {
    try { return await fn(...a); } catch (e) {
      if (!schemaError(e)) throw e;
      await api.init();
      return fn(...a);
    }
  };

  const api = {
    host: origin.replace(/^https?:\/\//, ''),

    async init() {
      await pipeline([
        { sql: SQL.schemaVersion },
        { sql: SQL.snapshots },
        { sql: SQL.index },
        { sql: SQL.seedVersion, args: [SCHEMA_VERSION] },
      ], smallCap);
      return { ok: true };
    },

    // row: {id, chatId, createdAt, appVersion, plainHmac, size, envelope(object|string)}
    async insertSnapshot(row) {
      row = row || {};
      const envelope = typeof row.envelope === 'string' ? row.envelope : JSON.stringify(row.envelope);
      const [r] = await pipeline([{
        sql: SQL.insert,
        args: [
          str(row.id, 'id'), str(row.chatId, 'chat id'), int(row.createdAt, 'time'),
          row.appVersion == null ? null : String(row.appVersion),
          str(row.plainHmac, 'hash'), int(row.size, 'size'), str(envelope, 'envelope'),
        ],
      }], smallCap);
      return { inserted: (r.affected_row_count || 0) > 0 };
    },

    // Metadata only (no envelope) newest first. cursor is opaque. -> {snapshots, nextCursor}
    async listSnapshots(o) {
      o = o || {};
      let limit = Number.isSafeInteger(o.limit) ? o.limit : 50;
      limit = Math.max(1, Math.min(200, limit));
      let stmt;
      if (o.cursor) {
        const m = /^(\d{1,16}):(.{1,200})$/.exec(String(o.cursor));
        if (!m) throw new BackupError('BAD_REQUEST', 'Bad cursor.');
        const ts = Number(m[1]);
        stmt = { sql: SQL.listAfter, args: [ts, ts, m[2], limit + 1] };
      } else {
        stmt = { sql: SQL.listFirst, args: [limit + 1] };
      }
      const [r] = await pipeline([stmt], smallCap);
      const rows = rowsOf(r);
      const more = rows.length > limit;
      const page = rows.slice(0, limit).map((x) => mapRow(x, false));
      const last = page[page.length - 1];
      return { snapshots: page, nextCursor: more && last ? last.createdAt + ':' + last.id : null };
    },

    // -> row with parsed envelope, or null
    async getSnapshot(id) {
      const [r] = await pipeline([{ sql: SQL.get, args: [str(id, 'id')] }], snapCap);
      const rows = rowsOf(r);
      return rows.length ? mapRow(rows[0], true) : null;
    },

    async stats() {
      const [r] = await pipeline([{ sql: SQL.stats }], smallCap);
      const row = rowsOf(r)[0] || {};
      return { count: row.count || 0, totalBytes: row.total_bytes || 0 };
    },
  };
  for (const m of ['insertSnapshot', 'listSnapshots', 'getSnapshot', 'stats']) api[m] = retrying(api[m]);
  return api;
}

module.exports = { createClient, validateTursoUrl, BackupError, SQL };
