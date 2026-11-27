// Base Winston transport for HTTP log shipping. Never blocks the app and never crashes it:
// - logs are queued in memory and sent in batches (size or interval, whichever first)
// - 429 / 5xx / network errors are retried with backoff (Retry-After honoured)
// - if the destination stays down, batches are spooled to a JSONL file and replayed later
// - the queue is bounded (oldest dropped) so a dead endpoint can't eat the server's memory
import Transport from 'winston-transport';
import fs from 'node:fs';
import path from 'node:path';

const warned = new Map();
export function warnOnce(key, msg, everyMs = 60_000) {
  const now = Date.now();
  if ((warned.get(key) || 0) + everyMs > now) return;
  warned.set(key, now);
  process.stderr.write(`[winston-error-tracker] ${msg}\n`);
}

/** JSON-safe copy of a Winston info object (drops Symbol keys used internally by Winston). */
export function toPlain(info) {
  const out = {};
  for (const k of Object.keys(info)) {
    const v = info[k];
    if (v === undefined || typeof v === 'function') continue;
    out[k] = v;
  }
  if (!out.timestamp) out.timestamp = new Date().toISOString();
  return out;
}

export function retryAfterMs(res) {
  const h = res?.headers?.get?.('retry-after');
  if (!h) return null;
  const s = Number(h);
  if (Number.isFinite(s)) return s * 1000;
  const d = Date.parse(h);
  return Number.isFinite(d) ? Math.max(0, d - Date.now()) : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref?.());

export class BatchHttpTransport extends Transport {
  constructor(opts = {}) {
    super(opts);
    this.name = opts.name || 'batch-http';
    this.batchSize = opts.batchSize ?? 50;
    this.flushIntervalMs = opts.flushIntervalMs ?? 2_000;
    this.maxQueue = opts.maxQueue ?? 5_000;
    this.retries = opts.retries ?? 3;
    this.retryBaseMs = opts.retryBaseMs ?? 500;
    this.maxRetryWaitMs = opts.maxRetryWaitMs ?? 30_000;
    this.timeoutMs = opts.timeoutMs ?? 8_000;
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
    this.spoolFile = opts.spoolFile || null;
    this.maxSpoolBytes = opts.maxSpoolBytes ?? 50 * 1024 * 1024;
    this.onError = opts.onError || null;
    this.queue = [];
    this.pausedUntil = 0;
    this.stats = { queued: 0, sent: 0, failed: 0, dropped: 0, spooled: 0, replayed: 0, retries: 0, skipped: 0, lastError: null, lastSuccessAt: null };
    this._chain = Promise.resolve();
    this._closed = false;
    this._timer = setInterval(() => { if (this.queue.length) this.flush().catch(() => {}); }, this.flushIntervalMs);
    this._timer.unref?.();
  }

  /** Convert a Winston info object into the destination's record shape. Return null to skip. */
  toRecord(info) { return toPlain(info); }

  /** Build the HTTP request for a batch: { url, headers, body }. */
  // eslint-disable-next-line no-unused-vars
  buildRequest(_batch) { throw new Error('buildRequest not implemented'); }

  log(info, callback) {
    try {
      const rec = this.toRecord(info);
      if (rec) {
        this.queue.push(rec);
        this.stats.queued++;
        if (this.queue.length > this.maxQueue) {
          const n = this.queue.length - this.maxQueue;
          this.queue.splice(0, n);
          this.stats.dropped += n;
          warnOnce(`${this.name}:drop`, `${this.name}: queue full, dropped ${n} oldest log(s)`);
        }
        if (this.queue.length >= this.batchSize) this.flush().catch(() => {});
      } else {
        this.stats.skipped++;
      }
    } catch (err) {
      warnOnce(`${this.name}:record`, `${this.name}: could not convert log record: ${err.message}`);
    }
    setImmediate(() => this.emit('logged', info));
    callback();
  }

  /** Send everything queued (and spooled). Calls are serialized; safe to call often. */
  flush() {
    this._chain = this._chain.then(() => this._drain()).catch((err) => {
      warnOnce(`${this.name}:drain`, `${this.name}: flush failed: ${err.message}`);
    });
    return this._chain;
  }

  async _drain() {
    let delivered = false;
    while (this.queue.length) {
      if (Date.now() < this.pausedUntil) return; // destination asked us to back off; keep queue
      const batch = this.queue.splice(0, this.batchSize);
      const result = await this._sendWithRetry(batch);
      if (result === 'ok') { delivered = true; continue; }
      if (result === 'retryable') this._spool(batch);
      else this.stats.failed += batch.length; // rejected (bad token, bad payload): spooling won't help
      return;
    }
    if (delivered && this.spoolFile) await this._replaySpool();
  }

  async _sendWithRetry(batch) {
    for (let attempt = 0; ; attempt++) {
      let res;
      let error;
      try {
        const { url, headers, body, method = 'POST' } = this.buildRequest(batch);
        res = await this.fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(this.timeoutMs) });
      } catch (err) {
        error = err;
      }
      if (res && res.ok) {
        this.stats.sent += batch.length;
        this.stats.lastSuccessAt = new Date().toISOString();
        this.onResponse?.(res);
        await res.arrayBuffer?.().catch(() => {});
        return 'ok';
      }
      const status = res?.status;
      const detail = error ? `${error.name === 'TimeoutError' ? 'timeout' : error.cause?.code || error.message}` : `HTTP ${status}`;
      this.stats.lastError = detail;
      const retryable = !res || status === 408 || status === 429 || status >= 500;
      if (res) await res.text?.().then((t) => { if (t) this.stats.lastError = `${detail} ${t.slice(0, 200)}`; }).catch(() => {});
      if (status === 429) {
        const wait = retryAfterMs(res) ?? this.onRateLimit?.(res) ?? 60_000;
        this.pausedUntil = Date.now() + wait;
      }
      if (!retryable) {
        warnOnce(`${this.name}:rejected:${status}`, `${this.name}: destination rejected ${batch.length} log(s) (${this.stats.lastError}). Check the token / URL.`);
        this.onError?.(new Error(this.stats.lastError), batch);
        return 'rejected';
      }
      if (attempt >= this.retries || status === 429 || this._closed) {
        warnOnce(`${this.name}:down`, `${this.name}: destination unavailable (${this.stats.lastError}); ${this.spoolFile ? 'spooling to disk' : 'logs dropped'}`);
        this.onError?.(new Error(this.stats.lastError), batch);
        return 'retryable';
      }
      this.stats.retries++;
      const wait = Math.min(this.maxRetryWaitMs, retryAfterMs(res) ?? this.retryBaseMs * 2 ** attempt * (1 + Math.random() * 0.3));
      await sleep(wait);
    }
  }

  _spool(batch) {
    if (!this.spoolFile) { this.stats.failed += batch.length; return; }
    try {
      fs.mkdirSync(path.dirname(this.spoolFile), { recursive: true });
      let size = 0;
      try { size = fs.statSync(this.spoolFile).size; } catch { /* new file */ }
      if (size > this.maxSpoolBytes) { this.stats.dropped += batch.length; warnOnce(`${this.name}:spoolfull`, `${this.name}: spool file full, dropping logs`); return; }
      fs.appendFileSync(this.spoolFile, batch.map((r) => JSON.stringify(r)).join('\n') + '\n');
      this.stats.spooled += batch.length;
    } catch (err) {
      this.stats.failed += batch.length;
      warnOnce(`${this.name}:spoolerr`, `${this.name}: cannot write spool: ${err.message}`);
    }
  }

  async _replaySpool() {
    const file = this.spoolFile;
    if (!fs.existsSync(file)) return;
    const work = `${file}.replay`;
    try { fs.renameSync(file, work); } catch { return; }
    const lines = fs.readFileSync(work, 'utf8').split('\n').filter(Boolean);
    const records = [];
    for (const l of lines) { try { records.push(JSON.parse(l)); } catch { /* skip corrupt line */ } }
    let i = 0;
    for (; i < records.length; i += this.batchSize) {
      const batch = records.slice(i, i + this.batchSize);
      const r = await this._sendWithRetry(batch);
      if (r !== 'ok') break;
      this.stats.replayed += batch.length;
    }
    const rest = records.slice(i);
    if (rest.length) {
      fs.appendFileSync(file, rest.map((r) => JSON.stringify(r)).join('\n') + '\n');
    }
    fs.rmSync(work, { force: true });
  }

  close() {
    this._closed = true;
    clearInterval(this._timer);
    return this.flush();
  }
}
