const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Settings for one mode ("normal" or "advanced") from config.json; empty when the agent has none.
const modeConfig = (cfg, mode) => (cfg.modes && Object.hasOwn(cfg.modes, mode) ? cfg.modes[mode] : {});

// CLI adapter: runs a locally logged-in CLI (no API key). Uses spawn without a shell, so prompt text can't inject commands.
function cliAdapter(cfg) {
  return (prompt, { mode = 'normal' } = {}) => new Promise((resolve, reject) => {
    // Order matters: some CLIs need their options before a trailing argument such as "-".
    const args = [...(cfg.args || []), ...(modeConfig(cfg, mode).args || []), ...(cfg.tailArgs || [])];
    const viaArg = cfg.promptVia === 'arg';
    if (viaArg) args.push(prompt);
    const p = spawn(cfg.command, args, { stdio: ['pipe', 'pipe', 'pipe'], cwd: os.tmpdir() });
    let out = '', err = '';
    const timer = setTimeout(() => { p.kill(); reject(new Error('timed out')); }, cfg.timeoutMs || 180000);
    p.stdout.on('data', d => (out += d));
    p.stderr.on('data', d => (err += d));
    p.stdin.on('error', () => {});
    p.on('error', e => { clearTimeout(timer); reject(new Error(`cannot run "${cfg.command}" (${e.code || e.message}). Is it installed and logged in?`)); });
    p.on('close', code => {
      clearTimeout(timer);
      if (code === 0 && out.trim()) resolve(out.trim());
      else reject(new Error((err.trim() || out.trim() || `exit code ${code}`).slice(0, 400)));
    });
    if (!viaArg) p.stdin.write(prompt);
    p.stdin.end();
  });
}

const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';

// The key comes only from a file (creating it is the opt-in). RTC_GEMINI_KEY_FILE overrides the path.
const geminiKeyFile = () => process.env.RTC_GEMINI_KEY_FILE || path.join(os.homedir(), '.config', 'round-table', 'gemini-key');

function readGeminiKey() {
  try { return fs.readFileSync(geminiKeyFile(), 'utf8').trim(); } catch { return ''; }
}

// Hides the current key in any text before it is stored or shown. Very short file contents are ignored.
function redactGeminiKey(s) {
  const key = readGeminiKey();
  return key.length >= 8 ? String(s).split(key).join('[key hidden]') : String(s);
}

// The same for raw bytes: only the key's byte sequence changes, even in a file that is not valid text.
function redactGeminiKeyBytes(buffer) {
  const key = readGeminiKey();
  if (key.length < 8) return buffer;
  const bytes = Buffer.from(key, 'utf8').toString('latin1'); // latin1 maps every byte to one character and back
  return Buffer.from(buffer.toString('latin1').split(bytes).join('[key hidden]'), 'latin1');
}

// Leaves out API agents that have no key. Mock mode keeps every agent.
function availableAgents(agents, { mock = false } = {}) {
  return agents.filter(a => mock || a.type !== 'gemini-api' || readGeminiKey());
}

// Gemini API adapter: uses your own key. Error messages must never contain it.
function geminiApiAdapter(cfg) {
  return async (prompt, { signal, mode = 'normal' } = {}) => {
    const model = modeConfig(cfg, mode).model || cfg.model || 'gemini-3.5-flash-lite';
    const key = readGeminiKey();
    if (!key) throw new Error('Gemini key file is missing or empty (see README)');
    // Checked here because fetch quotes an invalid header value in its own error.
    if (!/^[\x21-\x7e]+$/.test(key)) throw new Error('Gemini key file must contain only the key (see README)');
    const scrub = s => String(s).split(key).join('[key hidden]');
    const timeoutMs = cfg.timeoutMs || 180000;

    // AbortSignal.any needs a newer Node than the 18 we support, so combine the two by hand.
    const stopped = () => new DOMException('stopped', 'AbortError');
    if (signal?.aborted) throw stopped();
    const timeout = AbortSignal.timeout(timeoutMs);
    const request = new AbortController();
    const abort = () => request.abort();
    timeout.addEventListener('abort', abort);
    signal?.addEventListener('abort', abort);

    let res, raw;
    try {
      res = await fetch(GEMINI_URL, {
        method: 'POST',
        headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json', 'Api-Revision': '2026-05-20' },
        body: JSON.stringify({ model, input: prompt, store: false }),
        redirect: 'error', // never forward the key elsewhere
        signal: request.signal,
      });
      raw = await res.text();
    } catch (e) {
      if (signal?.aborted) throw stopped();
      if (timeout.aborted || e.name === 'TimeoutError') throw new Error('Gemini timed out');
      throw new Error(scrub(`cannot reach the Gemini API (${e.cause?.code || e.name}). Check your connection.`));
    } finally {
      signal?.removeEventListener('abort', abort);
    }

    let data = null;
    try { data = JSON.parse(raw); } catch { /* handled below */ }

    if (!res.ok) {
      const detail = scrub(data?.error?.message || '').slice(0, 300);
      const why = detail ? `: ${detail}` : '';
      if (res.status === 429) throw new Error(`Gemini quota or rate limit reached (HTTP 429). Try again later${why}`);
      if (res.status === 404) throw new Error(scrub(`Gemini model "${model}" not found (HTTP 404). Check the "model" names in config.json${why}`));
      if ([400, 401, 403].includes(res.status)) throw new Error(`Gemini rejected the request (HTTP ${res.status}). Check your key${why}`);
      throw new Error(`Gemini API error (HTTP ${res.status})${why}`);
    }

    const list = v => (Array.isArray(v) ? v : []);
    const text = list(data?.steps)
      .filter(s => s?.type === 'model_output') // skips thought steps
      .flatMap(s => list(s.content))
      .filter(c => c?.type === 'text' && typeof c.text === 'string')
      .map(c => c.text)
      .join('')
      .trim();
    if (!text) {
      const status = typeof data?.status === 'string' ? ` (status: ${scrub(data.status).slice(0, 60)})` : '';
      throw new Error(`Gemini returned no text; the response was empty or blocked${status}`);
    }
    return scrub(text);
  };
}

// Mock adapter for offline testing.
function mockAdapter(name, log = []) {
  let n = 0;
  return async (prompt, { mode = 'normal' } = {}) => {
    log.push({ name, prompt, mode });
    n++;
    const seen = [...new Set([...prompt.matchAll(/^\[([^\]]+)\]:/gm)].map(m => m[1]))];
    const note = mode === 'advanced' ? ' (advanced mode)' : '';
    return `${name} mock reply #${n}. I can see messages from: ${seen.join(', ') || 'nobody'}.${note}`;
  };
}

module.exports = { cliAdapter, geminiApiAdapter, geminiKeyFile, redactGeminiKey, redactGeminiKeyBytes, availableAgents, mockAdapter };
