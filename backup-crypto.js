// Encryption for cloud backups. AES-256-GCM, keys derived with HKDF-SHA256. Only node:crypto.
const crypto = require('crypto');

class BackupError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

const generateKey = () => crypto.randomBytes(32);

function checkKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new BackupError('KEY_MISSING', 'The backup key is missing or not valid.');
}

// Distinct purposes get distinct keys: 'enc' encrypts, 'mac' makes the opaque ids and content fingerprints.
function subkey(key, purpose) {
  checkKey(key);
  return Buffer.from(crypto.hkdfSync('sha256', key, Buffer.alloc(0), `round-table backup v1 ${purpose}`, 32));
}

// ---- Recovery code: 32 key bytes + 2 checksum bytes, Crockford base32, groups of 4 ----
const ALPHA = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const checksum = buf => crypto.createHash('sha256').update('round-table recovery v1').update(buf).digest().subarray(0, 2);

function encodeRecovery(key) {
  checkKey(key);
  const data = Buffer.concat([key, checksum(key)]);
  let bits = 0, acc = 0, out = '';
  for (const b of data) {
    acc = (acc << 8) | b; bits += 8;
    while (bits >= 5) { out += ALPHA[(acc >> (bits - 5)) & 31]; bits -= 5; }
    acc &= (1 << bits) - 1;
  }
  if (bits) out += ALPHA[(acc << (5 - bits)) & 31];
  return out.match(/.{1,4}/g).join('-');
}

function decodeRecovery(str) {
  const bad = () => new BackupError('BAD_REQUEST', 'That recovery code does not look right. Check it for typos and try again.');
  if (typeof str !== 'string' || str.length > 200) throw bad();
  const s = str.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (s.length !== 55) throw bad();
  let bits = 0, acc = 0;
  const bytes = [];
  for (const ch of s) {
    const v = ALPHA.indexOf(ch);
    if (v < 0) throw bad();
    acc = (acc << 5) | v; bits += 5;
    if (bits >= 8) { bytes.push((acc >> (bits - 8)) & 255); bits -= 8; acc &= (1 << bits) - 1; }
  }
  if (acc !== 0 || bytes.length !== 34) throw bad();
  const data = Buffer.from(bytes);
  const key = data.subarray(0, 32);
  if (!crypto.timingSafeEqual(data.subarray(32), checksum(key))) throw bad();
  return Buffer.from(key);
}

// ---- Encryption ----
const aad = (v, { snapshotId, chatId, createdAt }) => Buffer.from(`${v}|${snapshotId}|${chatId}|${createdAt}`, 'utf8');

function encrypt(key, meta, ) {
  const { plaintext } = meta;
  if (!Buffer.isBuffer(plaintext)) throw new BackupError('BAD_REQUEST', 'Nothing to encrypt.');
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', subkey(key, 'enc'), nonce);
  c.setAAD(aad(1, meta));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return { v: 1, alg: 'A256GCM', nonce: nonce.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}

function decrypt(key, meta, envelope) {
  const fail = () => new BackupError('DECRYPT_FAILED', 'This backup could not be unlocked with your key.');
  const k = subkey(key, 'enc');
  try {
    if (!envelope || envelope.v !== 1 || envelope.alg !== 'A256GCM') throw new Error('format');
    const nonce = Buffer.from(String(envelope.nonce), 'base64');
    const tag = Buffer.from(String(envelope.tag), 'base64');
    if (nonce.length !== 12 || tag.length !== 16) throw new Error('size');
    const d = crypto.createDecipheriv('aes-256-gcm', k, nonce);
    d.setAAD(aad(envelope.v, meta));
    d.setAuthTag(tag);
    return Buffer.concat([d.update(Buffer.from(String(envelope.ct), 'base64')), d.final()]);
  } catch { throw fail(); }
}

const hmac = (k, data) => crypto.createHmac('sha256', k).update(data).digest('hex');
const opaqueChatId = (key, id) => hmac(subkey(key, 'mac'), 'chat:' + id);
const contentHmac = (key, buf) => hmac(subkey(key, 'mac'), buf);

module.exports = { BackupError, generateKey, encodeRecovery, decodeRecovery, subkey, encrypt, decrypt, opaqueChatId, contentHmac };
