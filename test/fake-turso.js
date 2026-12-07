'use strict';
// Fake Turso server (test helper). Implements the /v2/pipeline subset used by turso.js
// with an in-memory store. Listens on 127.0.0.1, random port. Never contacts the network.
const http = require('node:http');
const { SQL } = require('../turso.js');

const norm = (s) => s.replace(/\s+/g, ' ').trim();

function createFakeTurso({ token = 'test-token' } = {}) {
  const store = { schema_version: [], snapshots: new Map(), tables: new Set(), indexes: new Set() };
  const state = {
    requests: [],          // {sql, args} of every executed statement
    inject: null,          // null | {mode:'status',status} | {mode:'slow',ms} | {mode:'redirect'} | {mode:'oversize',bytes} | {mode:'errorResult'}
    pipelineCalls: 0,
  };

  const text = (v) => ({ type: 'text', value: v });
  const intv = (v) => ({ type: 'integer', value: String(v) });
  const val = (v) => (v == null ? { type: 'null' } : typeof v === 'number' ? intv(v) : text(v));

  function decodeArg(a) {
    if (!a || typeof a.type !== 'string') throw new Error('bad arg');
    if (a.type === 'text') { if (typeof a.value !== 'string') throw new Error('bad text'); return a.value; }
    if (a.type === 'integer') { if (typeof a.value !== 'string' || !/^-?\d+$/.test(a.value)) throw new Error('bad integer'); return Number(a.value); }
    if (a.type === 'blob') return Buffer.from(a.base64, 'base64');
    if (a.type === 'null') return null;
    throw new Error('bad arg type ' + a.type);
  }

  const result = (cols, rows, affected = 0) => ({
    cols: cols.map((name) => ({ name, decltype: null })),
    rows, affected_row_count: affected, last_insert_rowid: null,
    replication_index: null, rows_read: rows.length, rows_written: affected, query_duration_ms: 0,
  });

  function exec(sql, args) {
    const s = norm(sql);
    if (s === norm(SQL.schemaVersion)) { store.tables.add('schema_version'); return result([], []); }
    if (s === norm(SQL.snapshots)) { store.tables.add('snapshots'); return result([], []); }
    if (s === norm(SQL.index)) { store.indexes.add('snapshots_chat_created'); return result([], []); }
    if (s === norm(SQL.seedVersion)) {
      if (!store.tables.has('schema_version')) throw new Error('no such table: schema_version');
      if (store.schema_version.length === 0) { store.schema_version.push(args[0]); return result([], [], 1); }
      return result([], [], 0);
    }
    if (!store.tables.has('snapshots')) throw new Error('no such table: snapshots');
    if (s === norm(SQL.insert)) {
      if (args.length !== 7 || args.some((a, i) => a === null && ![3].includes(i))) throw new Error('NOT NULL constraint failed');
      const [id, chat_id, created_at, app_version, plain_hmac, size, envelope] = args;
      if (typeof created_at !== 'number' || typeof size !== 'number') throw new Error('datatype mismatch');
      if (store.snapshots.has(id)) return result([], [], 0);
      store.snapshots.set(id, { id, chat_id, created_at, app_version, plain_hmac, size, envelope });
      return result([], [], 1);
    }
    const meta = ['id', 'chat_id', 'created_at', 'app_version', 'plain_hmac', 'size'];
    const sorted = () => [...store.snapshots.values()].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    if (s === norm(SQL.listFirst)) {
      return result(meta, sorted().slice(0, args[0]).map((r) => meta.map((k) => val(r[k]))));
    }
    if (s === norm(SQL.listAfter)) {
      const [t1, t2, id, limit] = args;
      const rows = sorted().filter((r) => r.created_at < t1 || (r.created_at === t2 && r.id < id)).slice(0, limit);
      return result(meta, rows.map((r) => meta.map((k) => val(r[k]))));
    }
    if (s === norm(SQL.get)) {
      const r = store.snapshots.get(args[0]);
      const cols = meta.concat('envelope');
      return result(cols, r ? [cols.map((k) => val(r[k]))] : []);
    }
    if (s === norm(SQL.stats)) {
      let total = 0;
      for (const r of store.snapshots.values()) total += r.size;
      return result(['count', 'total_bytes'], [[intv(store.snapshots.size), intv(total)]]);
    }
    throw new Error('near "' + s.slice(0, 20) + '": syntax error');
  }

  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/v2/pipeline') { res.writeHead(404); return res.end(); }
      state.pipelineCalls++;
      const inj = state.inject;
      if (inj && inj.mode === 'redirect') {
        res.writeHead(302, { Location: 'http://127.0.0.1:1/elsewhere' });
        return res.end();
      }
      if (inj && inj.mode === 'status') { res.writeHead(inj.status, { 'Content-Type': 'application/json' }); return res.end('{"error":"injected"}'); }
      if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end('{"error":"The JWT is invalid"}'); }
      if (inj && inj.mode === 'slow') { const t = setTimeout(() => { try { res.writeHead(200); res.end('{"results":[]}'); } catch (_) {} }, inj.ms); res.on('close', () => clearTimeout(t)); return; }
      if (inj && inj.mode === 'oversize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const total = inj.bytes; let sent = 0; const piece = Buffer.alloc(64 * 1024, 32);
        const pump = () => {
          while (sent < total) {
            const n = Math.min(piece.length, total - sent);
            sent += n;
            if (!res.write(n === piece.length ? piece : piece.subarray(0, n))) return res.once('drain', pump);
          }
          res.end();
        };
        res.on('close', () => { sent = total; });
        return pump();
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) { res.writeHead(400); return res.end('{"error":"bad json"}'); }
      const results = [];
      for (const r of body.requests || []) {
        if (r.type === 'close') { results.push({ type: 'ok', response: { type: 'close' } }); continue; }
        if (r.type !== 'execute') { results.push({ type: 'error', error: { message: 'unsupported request', code: 'UNSUPPORTED' } }); continue; }
        try {
          if (inj && inj.mode === 'errorResult') throw new Error('injected SQL failure for ' + token);
          const args = (r.stmt.args || []).map(decodeArg);
          state.requests.push({ sql: r.stmt.sql, args });
          results.push({ type: 'ok', response: { type: 'execute', result: exec(r.stmt.sql, args) } });
        } catch (e) {
          results.push({ type: 'error', error: { message: e.message, code: 'SQLITE_ERROR' } });
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ baton: null, base_url: null, results }));
    });
  });

  return {
    store, state,
    token,
    start() {
      return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
        resolve('http://127.0.0.1:' + server.address().port);
      }));
    },
    stop() { return new Promise((resolve) => { server.closeAllConnections && server.closeAllConnections(); server.close(() => resolve()); }); },
    inject(i) { state.inject = i; },
  };
}

module.exports = { createFakeTurso };
