// Pure size and usage checks for cloud backup. Nothing here deletes anything.
const MB = 1024 * 1024, GB = 1024 * MB, DAY = 86400000;
const THRESHOLDS = { 'local-size': 200 * MB, 'remote-size': GB, 'disk-free': 10 * GB, 'monthly-writes': 5000000 };
const REWARN_GROWTH = 1.25;
const REWARN_DAYS = 30;
const SAFE = ' Nothing is deleted automatically.';
const fmt = n => n >= GB ? `${(n / GB).toFixed(1)} GB` : `${Math.round(n / MB)} MB`;

const num = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function suppressed(kind, value, d, now) {
  if (!d || !num(d.value) || !num(d.at)) return false;
  if (now - d.at >= REWARN_DAYS * DAY) return false;
  if (kind === 'disk-free') return value > d.value * (2 - REWARN_GROWTH); // re-warn when free space shrinks a further 25%
  return value < d.value * REWARN_GROWTH;
}

function evaluate({ localBytes, remoteBytes, freeBytes, monthlyWrites, state, now = Date.now() } = {}) {
  const dismissed = (state && state.dismissed) || {};
  const out = [];
  const add = (kind, value, message) => {
    if (!suppressed(kind, value, dismissed[kind], now)) out.push({ kind, level: 'warn', message: message + SAFE, value });
  };
  if (num(localBytes) && localBytes > THRESHOLDS['local-size']) {
    add('local-size', localBytes, `Your saved chats now take up ${fmt(localBytes)} on this Mac. Backups will get bigger and slower.`);
  }
  if (num(remoteBytes) && remoteBytes > THRESHOLDS['remote-size']) {
    add('remote-size', remoteBytes, `Your cloud backup now holds ${fmt(remoteBytes)}, which may pass the free storage of your database plan.`);
  }
  if (num(freeBytes) && freeBytes < THRESHOLDS['disk-free']) {
    add('disk-free', freeBytes, `This Mac has only ${fmt(freeBytes)} of free disk space left.`);
  }
  if (num(monthlyWrites) && monthlyWrites > THRESHOLDS['monthly-writes']) {
    add('monthly-writes', monthlyWrites, `Backups have used ${monthlyWrites.toLocaleString('en-US')} database writes this month, which may pass your plan's limit.`);
  }
  return out;
}

module.exports = { evaluate, THRESHOLDS };
