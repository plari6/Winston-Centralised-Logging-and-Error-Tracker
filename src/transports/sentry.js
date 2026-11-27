// Lightweight Sentry transport using the envelope HTTP API (no @sentry/node SDK, no monkey-patching).
// Adds quota protection that the SDK lacks out of the box for log-driven events:
//   - per-fingerprint dedupe window (a crash loop sends 1 event, not 10,000)
//   - events-per-minute cap and sample rate
//   - honours 429 Retry-After / X-Sentry-Rate-Limits
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { BatchHttpTransport, toPlain } from './batch-http.js';
import { groupKey, parseStack } from '../fingerprint.js';

const LEVEL_MAP = { error: 'error', warn: 'warning', info: 'info', http: 'info', verbose: 'debug', debug: 'debug', silly: 'debug' };

export function parseDsn(dsn) {
  let u;
  try { u = new URL(dsn); } catch { throw new Error('Invalid SENTRY_DSN (expected https://<key>@<host>/<projectId>)'); }
  const parts = u.pathname.split('/').filter(Boolean);
  const projectId = parts.pop();
  if (!u.username || !projectId) throw new Error('Invalid SENTRY_DSN: missing public key or project id');
  const prefix = parts.length ? `/${parts.join('/')}` : '';
  return {
    publicKey: decodeURIComponent(u.username),
    host: u.host,
    projectId,
    envelopeUrl: `${u.protocol}//${u.host}${prefix}/api/${projectId}/envelope/`,
  };
}

/** Sentry wants frames oldest-first (crashing frame last). */
function toSentryFrames(stack) {
  return parseStack(stack)
    .filter((f) => f.file)
    .reverse()
    .map((f) => ({ filename: f.file, abs_path: f.file, function: f.fn, lineno: f.line, colno: f.col, in_app: f.inApp }));
}

function exceptionValues(err, handled) {
  const chain = [];
  let cur = err;
  for (let i = 0; cur && typeof cur === 'object' && i < 4; i++) { chain.push(cur); cur = cur.cause; }
  // Sentry: the LAST value is the primary exception, causes come before it
  return chain.reverse().map((e, i, arr) => ({
    type: e.type || 'Error',
    value: String(e.message ?? ''),
    stacktrace: e.stack ? { frames: toSentryFrames(e.stack) } : undefined,
    mechanism: i === arr.length - 1 ? { type: 'winston', handled } : { type: 'chained', handled: true },
  }));
}

export function toSentryEvent(rec, { release, environment, serverName = os.hostname() } = {}) {
  const { timestamp, level, message, error, service, env, user, requestId, method, route, path, url, fatal, fingerprint, tags: userTags, ...extra } = rec;
  delete extra.release; delete extra.host; delete extra.pid;
  const ts = Date.parse(timestamp) || Date.now();
  const tags = { service, route, method, request_id: requestId, ...(userTags && typeof userTags === 'object' ? userTags : {}) };
  for (const k of Object.keys(tags)) if (tags[k] === undefined || tags[k] === null) delete tags[k];
  const event = {
    event_id: randomUUID().replace(/-/g, ''),
    timestamp: ts / 1000,
    platform: 'node',
    level: fatal ? 'fatal' : LEVEL_MAP[level] || 'error',
    logger: service || 'winston',
    server_name: serverName,
    environment: environment || env || 'production',
    release: release || rec.release || undefined,
    tags,
    extra: { ...extra, log_message: message },
    contexts: { runtime: { name: 'node', version: process.version } },
  };
  if (error && typeof error === 'object') {
    event.exception = { values: exceptionValues(error, !fatal) };
    if (message && message !== error.message) event.message = { formatted: String(message) };
  } else {
    event.message = { formatted: String(message ?? '') };
  }
  if (user && typeof user === 'object') event.user = user;
  if (method || url || path) event.request = { method, url: url || path };
  if (fingerprint) event.fingerprint = [].concat(fingerprint).map(String);
  return event;
}

export class SentryTransport extends BatchHttpTransport {
  constructor(opts = {}) {
    if (!opts.dsn) throw new Error('SentryTransport: dsn is required (SENTRY_DSN)');
    super({ name: 'sentry', level: 'error', ...opts, batchSize: 1 });
    this.dsn = parseDsn(opts.dsn);
    this.rawDsn = opts.dsn;
    this.release = opts.release;
    this.environment = opts.environment;
    this.sampleRate = opts.sampleRate ?? 1;
    this.maxPerMinute = opts.maxPerMinute ?? 60;
    this.dedupeMs = opts.dedupeMs ?? 60_000;
    this.random = opts.random || Math.random;
    this.now = opts.now || Date.now;
    this._seen = new Map(); // fingerprint -> last sent ms
    this._window = { start: 0, count: 0 };
    this.stats.deduped = 0;
    this.stats.sampledOut = 0;
    this.stats.capped = 0;
  }

  toRecord(info) {
    const rec = toPlain(info);
    const now = this.now();
    if (this.sampleRate < 1 && this.random() >= this.sampleRate) { this.stats.sampledOut++; return null; }
    const fp = groupKey(rec).fingerprint;
    const last = this._seen.get(fp);
    if (last && now - last < this.dedupeMs) { this.stats.deduped++; return null; }
    if (now - this._window.start >= 60_000) this._window = { start: now, count: 0 };
    if (this._window.count >= this.maxPerMinute) { this.stats.capped++; return null; }
    this._window.count++;
    this._seen.set(fp, now);
    if (this._seen.size > 5_000) this._seen.delete(this._seen.keys().next().value);
    return toSentryEvent(rec, { release: this.release, environment: this.environment });
  }

  onRateLimit(res) {
    // "60:error;default:organization, 2700::project" -> seconds for the error category
    const h = res?.headers?.get?.('x-sentry-rate-limits');
    if (!h) return null;
    for (const part of h.split(',')) {
      const [secs, cats = ''] = part.trim().split(':');
      const list = cats.split(';').filter(Boolean);
      if (!list.length || list.includes('error') || list.includes('default')) return Number(secs) * 1000 || null;
    }
    return null;
  }

  buildRequest([event]) {
    const header = { event_id: event.event_id, sent_at: new Date().toISOString(), dsn: this.rawDsn };
    const payload = JSON.stringify(event);
    const body = `${JSON.stringify(header)}\n${JSON.stringify({ type: 'event', length: Buffer.byteLength(payload) })}\n${payload}\n`;
    return {
      url: this.dsn.envelopeUrl,
      headers: {
        'content-type': 'application/x-sentry-envelope',
        'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${this.dsn.publicKey}, sentry_client=winston-error-tracker/1.0.0`,
      },
      body,
    };
  }
}
