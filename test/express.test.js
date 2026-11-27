import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createLogger } from '../src/logger.js';
import { requestContext, httpLogger, errorHandler, traceJob } from '../src/express.js';
import { installProcessHandlers } from '../src/process.js';
import { getContext } from '../src/context.js';
import { MemoryTransport } from './helpers.js';

async function setup(opts = {}) {
  const mem = new MemoryTransport();
  const logger = createLogger({ service: 'api', env: 'test', console: false, level: 'debug', transports: [mem] });
  const app = express();
  app.use(express.json());
  app.use(requestContext());
  app.use(httpLogger(logger, { slowMs: 50 }));
  app.use((req, _res, next) => { if (req.headers['x-user']) req.user = { id: req.headers['x-user'], email: 'u@x.io', password: 'secret' }; next(); });
  app.get('/ok/:id', (req, res) => { logger.info('handling', { id: req.params.id }); res.json({ ok: true }); });
  app.get('/slow', async (_req, res) => { await new Promise((r) => setTimeout(r, 70)); res.send('ok'); });
  app.get('/boom/:id', async () => { await new Promise((r) => setTimeout(r, 1)); throw new TypeError('db said: password=hunter2 is wrong'); });
  app.post('/bad', () => { const e = new Error('email is required'); e.status = 422; throw e; });
  app.use(errorHandler(logger, opts));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  return { logger, mem, url, close: () => new Promise((r) => server.close(r)) };
}

test('request id is generated, returned, propagated to every log, and an incoming one is reused', async () => {
  const t = await setup();
  const r1 = await fetch(`${t.url}/ok/5`);
  const id = r1.headers.get('x-request-id');
  assert.match(id, /^[0-9a-f-]{36}$/);
  const r2 = await fetch(`${t.url}/ok/6`, { headers: { 'x-request-id': 'upstream-abc' } });
  assert.equal(r2.headers.get('x-request-id'), 'upstream-abc');
  const r3 = await fetch(`${t.url}/ok/7`, { headers: { 'x-request-id': 'bad id <script>' } });
  assert.notEqual(r3.headers.get('x-request-id'), 'bad id <script>');
  await t.logger.flush();
  const handling = t.mem.records.filter((r) => r.message === 'handling');
  assert.equal(handling[0].requestId, id);
  assert.equal(handling[1].requestId, 'upstream-abc');
  await t.close();
});

test('access log uses the route template, status, duration, user; slow requests become warn', async () => {
  const t = await setup();
  await fetch(`${t.url}/ok/123`, { headers: { 'x-user': 'u9' } });
  await fetch(`${t.url}/slow`);
  await fetch(`${t.url}/nope`);
  await new Promise((r) => setTimeout(r, 20));
  await t.logger.flush();
  const http = t.mem.records.filter((r) => r.kind === 'http');
  const ok = http.find((r) => r.path === '/ok/123');
  assert.equal(ok.route, '/ok/:id');
  assert.equal(ok.status, 200);
  assert.equal(ok.level, 'http');
  assert.deepEqual(ok.user, { id: 'u9', email: 'u@x.io' });
  assert.ok(ok.durationMs >= 0);
  const slow = http.find((r) => r.path === '/slow');
  assert.equal(slow.level, 'warn');
  assert.equal(slow.slow, true);
  assert.equal(http.find((r) => r.path === '/nope').route, '(unmatched)');
  await t.close();
});

test('5xx: logged as error with context + redaction; client gets generic message and request id in production', async () => {
  const t = await setup({ expose: false });
  const res = await fetch(`${t.url}/boom/42?debug=1`, { headers: { 'x-user': 'u1' } });
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.error.message, 'Internal Server Error');
  assert.equal(body.error.requestId, res.headers.get('x-request-id'));
  await new Promise((r) => setTimeout(r, 20));
  await t.logger.flush();
  const e = t.mem.records.find((r) => r.level === 'error');
  assert.equal(e.message, 'GET /boom/:id failed');
  assert.equal(e.kind, 'request-error');
  assert.equal(e.error.type, 'TypeError');
  assert.match(e.error.message, /password=\[REDACTED\]/);
  assert.equal(e.route, '/boom/:id');
  assert.deepEqual(e.query, { debug: '1' });
  assert.equal(e.user.id, 'u1');
  assert.equal(e.requestId, body.error.requestId);
  const access = t.mem.records.find((r) => r.kind === 'http' && r.status === 500);
  assert.equal(access.level, 'warn', 'access log for 5xx is warn, the error itself is the issue');
  await t.close();
});

test('4xx: warn (no issue), real message returned to client', async () => {
  const t = await setup();
  const res = await fetch(`${t.url}/bad`, { method: 'POST' });
  assert.equal(res.status, 422);
  assert.equal((await res.json()).error.message, 'email is required');
  await t.logger.flush();
  assert.equal(t.mem.records.filter((r) => r.level === 'error').length, 0);
  assert.ok(t.mem.records.find((r) => r.level === 'warn' && /422/.test(r.message)));
  await t.close();
});

test('traceJob gives background jobs their own context', async () => {
  let seen;
  await traceJob('nightly', async () => { seen = getContext(); })();
  assert.equal(seen.job, 'nightly');
  assert.ok(seen.jobRunId);
});

test('process handlers log + flush crashes and unhandled rejections before exiting', async () => {
  const mem = new MemoryTransport();
  const logger = createLogger({ service: 'p', console: false, transports: [mem] });
  let flushed = 0;
  const origFlush = logger.flush;
  logger.flush = async (...a) => { flushed++; return origFlush(...a); };
  const exits = [];
  const uninstall = installProcessHandlers(logger, { signals: [], exit: (c) => exits.push(c) });
  assert.ok(process.listeners('uncaughtException').includes(uninstall.handlers.onUncaught));
  uninstall.handlers.onRejection('plain string reason');
  await uninstall.handlers.onUncaught(new Error('fatal thing'), 'uncaughtException');
  uninstall();
  assert.ok(!process.listeners('uncaughtException').includes(uninstall.handlers.onUncaught));
  const [rej, crash] = mem.records;
  assert.match(rej.error.message, /plain string reason/);
  assert.equal(crash.fatal, true);
  assert.equal(crash.error.message, 'fatal thing');
  assert.equal(flushed, 1);
  assert.deepEqual(exits, [1]);
});
