import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLogger } from '../src/logger.js';
import { LogtailTransport } from '../src/transports/logtail.js';
import { SentryTransport, parseDsn } from '../src/transports/sentry.js';
import { CollectorTransport } from '../src/transports/collector.js';
import { fakeServer } from './helpers.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'logtrack-'));
const quiet = { console: false, retryBaseMs: 5, flushIntervalMs: 60_000 };

test('Logtail: batches records with dt + bearer token', async () => {
  const srv = await fakeServer(() => ({ status: 202 }));
  const logger = createLogger({ service: 'api', ...quiet, logtail: { sourceToken: 'tok', endpoint: srv.url, level: 'info' } });
  logger.info('one', { a: 1 });
  logger.debug('filtered by transport level');
  logger.error('two', { err: new Error('x') });
  await logger.flush();
  assert.equal(srv.calls.length, 1);
  const c = srv.calls[0];
  assert.equal(c.headers.authorization, 'Bearer tok');
  assert.equal(c.json.length, 2);
  assert.ok(c.json[0].dt);
  assert.equal(c.json[0].message, 'one');
  assert.equal(c.json[0].service, 'api');
  assert.equal(c.json[1].error.message, 'x');
  assert.equal(logger.shippingStats().logtail.sent, 2);
  await srv.close();
});

test('Logtail endpoint without scheme gets https://', () => {
  const t = new LogtailTransport({ sourceToken: 't', endpoint: 's1.eu-nbg-2.betterstackdata.com' });
  assert.equal(t.endpoint, 'https://s1.eu-nbg-2.betterstackdata.com');
  t.close();
});

test('retries 5xx with backoff and then succeeds', async () => {
  const srv = await fakeServer((_c, n) => ({ status: n < 3 ? 503 : 200 }));
  const t = new CollectorTransport({ url: srv.url, token: 'k', retryBaseMs: 5, flushIntervalMs: 60_000 });
  t.log({ level: 'info', message: 'hi' }, () => {});
  await t.flush();
  assert.equal(srv.calls.length, 3);
  assert.equal(t.stats.sent, 1);
  assert.equal(t.stats.retries, 2);
  assert.equal(srv.calls[2].headers.authorization, 'Bearer k');
  assert.deepEqual(srv.calls[2].json.logs[0].message, 'hi');
  await t.close();
  await srv.close();
});

test('spools to disk while the destination is down and replays after recovery', async () => {
  let down = true;
  const srv = await fakeServer(() => ({ status: down ? 500 : 200 }));
  const spoolFile = path.join(tmp(), 'spool.jsonl');
  const t = new CollectorTransport({ url: srv.url, retries: 1, retryBaseMs: 5, spoolFile, flushIntervalMs: 60_000 });
  t.log({ level: 'error', message: 'lost?' }, () => {});
  await t.flush();
  assert.equal(t.stats.spooled, 1);
  assert.ok(fs.readFileSync(spoolFile, 'utf8').includes('lost?'));
  down = false;
  const before = srv.calls.length;
  t.log({ level: 'info', message: 'back' }, () => {});
  await t.flush();
  assert.equal(t.stats.replayed, 1);
  assert.equal(fs.existsSync(spoolFile), false);
  const msgs = srv.calls.slice(before).flatMap((c) => c.json.logs.map((l) => l.message));
  assert.ok(msgs.includes('lost?') && msgs.includes('back'));
  await t.close();
  await srv.close();
});

test('4xx (bad token) is not retried and not spooled', async () => {
  const srv = await fakeServer(() => ({ status: 401, body: '{"error":"bad token"}' }));
  const spoolFile = path.join(tmp(), 's.jsonl');
  const t = new CollectorTransport({ url: srv.url, retryBaseMs: 5, spoolFile, flushIntervalMs: 60_000 });
  t.log({ level: 'info', message: 'x' }, () => {});
  await t.flush();
  assert.equal(srv.calls.length, 1);
  assert.equal(t.stats.failed, 1);
  assert.equal(fs.existsSync(spoolFile), false);
  assert.match(t.stats.lastError, /401/);
  await t.close();
  await srv.close();
});

test('network failure never throws into the app and queue is bounded', async () => {
  const t = new CollectorTransport({ url: 'http://127.0.0.1:1', retries: 0, maxQueue: 3, batchSize: 100, flushIntervalMs: 60_000, timeoutMs: 500 });
  for (let i = 0; i < 5; i++) t.log({ level: 'info', message: `m${i}` }, () => {});
  assert.equal(t.queue.length, 3);
  assert.equal(t.stats.dropped, 2);
  await t.flush();
  assert.equal(t.stats.failed, 3);
  assert.ok(t.stats.lastError);
  await t.close();
});

test('429 pauses sending until Retry-After', async () => {
  const srv = await fakeServer(() => ({ status: 429, headers: { 'retry-after': '120' } }));
  const t = new CollectorTransport({ url: srv.url, retryBaseMs: 5, flushIntervalMs: 60_000 });
  t.log({ level: 'info', message: 'a' }, () => {});
  await t.flush();
  assert.ok(t.pausedUntil > Date.now() + 100_000);
  t.log({ level: 'info', message: 'b' }, () => {});
  await t.flush();
  assert.equal(srv.calls.length, 1, 'no new request while paused');
  assert.equal(t.queue.length, 1);
  await srv.close();
});

test('parseDsn builds the envelope URL (incl. self-hosted path prefix)', () => {
  assert.deepEqual(parseDsn('https://abc@o123.ingest.sentry.io/456'), { publicKey: 'abc', host: 'o123.ingest.sentry.io', projectId: '456', envelopeUrl: 'https://o123.ingest.sentry.io/api/456/envelope/' });
  assert.equal(parseDsn('http://k@sentry.local:9000/sub/7').envelopeUrl, 'http://sentry.local:9000/sub/api/7/envelope/');
  assert.throws(() => parseDsn('nonsense'), /Invalid SENTRY_DSN/);
});

test('Sentry: sends an envelope with exception, chained cause, frames oldest-first, tags and user', async () => {
  const srv = await fakeServer(() => ({ status: 200 }));
  const dsn = `${srv.url.replace('http://', 'http://pubkey@')}/42`;
  const logger = createLogger({ service: 'api', env: 'production', release: 'r1', ...quiet, sentry: { dsn } });
  logger.info('not sent (below error)');
  const err = new TypeError('Cannot read properties of undefined', { cause: new Error('root cause') });
  logger.error('Order failed', { err, requestId: 'rq', route: '/orders/:id', method: 'GET', user: { id: 5 } });
  await logger.flush();
  assert.equal(srv.calls.length, 1);
  const c = srv.calls[0];
  assert.equal(c.url, '/api/42/envelope/');
  assert.match(c.headers['x-sentry-auth'], /sentry_key=pubkey/);
  const [h, item, payload] = c.raw.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(h.event_id, payload.event_id);
  assert.equal(item.type, 'event');
  assert.equal(payload.level, 'error');
  assert.equal(payload.environment, 'production');
  assert.equal(payload.release, 'r1');
  assert.equal(payload.tags.route, '/orders/:id');
  assert.equal(payload.tags.request_id, 'rq');
  assert.deepEqual(payload.user, { id: 5 });
  const vals = payload.exception.values;
  assert.equal(vals.at(-1).type, 'TypeError', 'primary exception is last');
  assert.equal(vals[0].value, 'root cause');
  const frames = vals.at(-1).stacktrace.frames;
  assert.match(frames.at(-1).filename, /transports\.test\.js$/, 'crashing frame last');
  assert.equal(payload.message.formatted, 'Order failed');
  await srv.close();
});

test('Sentry quota guard: dedupe window, per-minute cap, sample rate', async () => {
  let now = 1_000_000;
  const t = new SentryTransport({ dsn: 'https://k@h/1', dedupeMs: 60_000, maxPerMinute: 2, now: () => now, flushIntervalMs: 60_000 });
  const ev = (msg) => ({ level: 'error', message: msg, service: 's', error: { type: 'Error', message: msg, stack: `Error: ${msg}\n    at f (/a.js:1:1)` } });
  assert.ok(t.toRecord(ev('a 1')));
  assert.equal(t.toRecord(ev('a 2')), null, 'same fingerprint (numbers normalized) deduped');
  assert.ok(t.toRecord(ev('b')));
  assert.equal(t.toRecord(ev('c')), null, 'capped at 2/min');
  now += 61_000;
  assert.ok(t.toRecord(ev('a 3')), 'dedupe window and minute window expired');
  assert.deepEqual([t.stats.deduped, t.stats.capped], [1, 1]);
  const s = new SentryTransport({ dsn: 'https://k@h/1', sampleRate: 0.5, random: () => 0.9, flushIntervalMs: 60_000 });
  assert.equal(s.toRecord(ev('z')), null);
  assert.equal(s.stats.sampledOut, 1);
  assert.equal(t.onRateLimit({ headers: new Headers({ 'x-sentry-rate-limits': '60:transaction:key, 120:error;default:organization' }) }), 120_000);
  t.close(); s.close();
});
