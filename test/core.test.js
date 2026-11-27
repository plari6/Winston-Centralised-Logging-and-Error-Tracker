import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRedactor, serializeError, luhn } from '../src/redact.js';
import { parseStack, normalizeMessage, groupKey } from '../src/fingerprint.js';
import { createLogger } from '../src/logger.js';
import { runWithContext, setUser } from '../src/context.js';
import { loggerOptionsFromEnv } from '../src/config.js';
import { MemoryTransport } from './helpers.js';

test('redactor masks sensitive keys at any depth, case/punctuation-insensitive', () => {
  const r = createRedactor({ keys: ['customSecret'] });
  const out = r({ user: { password: 'p', name: 'a' }, headers: { Authorization: 'Bearer x', 'X-Api-Key': 'k' }, list: [{ token: 't' }], custom_secret: 1 });
  assert.equal(out.user.password, '[REDACTED]');
  assert.equal(out.user.name, 'a');
  assert.equal(out.headers.Authorization, '[REDACTED]');
  assert.equal(out.headers['X-Api-Key'], '[REDACTED]');
  assert.equal(out.list[0].token, '[REDACTED]');
  assert.equal(out.custom_secret, '[REDACTED]');
});

test('redactor masks secrets inside free text: bearer, JWT, keys, connection strings, cards (Luhn)', () => {
  const r = createRedactor();
  const s = r('auth Bearer abcdefghijklmnop jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijk key sk_live_abcdefghijklmnop url postgres://app:hunter2@db:5432/x card 4242 4242 4242 4242 order 1234567890123 ?password=abc&x=1');
  assert.match(s, /Bearer \[REDACTED\]/);
  assert.match(s, /\[JWT\]/);
  assert.match(s, /\[API_KEY\]/);
  assert.match(s, /postgres:\/\/app:\[REDACTED\]@db/);
  assert.match(s, /card \[CARD\]/);
  assert.match(s, /order 1234567890123/, 'non-Luhn numbers stay (order ids)');
  assert.match(s, /password=\[REDACTED\]&x=1/);
  assert.ok(luhn('4242424242424242'));
  assert.ok(!luhn('4242424242424241'));
  assert.equal(createRedactor({ emails: true })('mail a.b@c.io'), 'mail [EMAIL]');
});

test('redactor handles circular refs, Errors, Buffers, BigInt and long strings', () => {
  const o = { a: 1, big: 10n, buf: Buffer.from('abc'), long: 'x'.repeat(9000) };
  o.self = o;
  const out = createRedactor()(o);
  assert.equal(out.self, '[Circular]');
  assert.equal(out.big, '10');
  assert.equal(out.buf, '[Buffer 3 bytes]');
  assert.match(out.long, /truncated 1000 chars/);
});

test('serializeError keeps type, code, cause chain and Axios-style response without the request', () => {
  const cause = new Error('socket timeout');
  const e = new TypeError('outer', { cause });
  e.code = 'E_OUT';
  e.response = { status: 502, statusText: 'Bad Gateway', data: 'huge' };
  e.config = { url: 'https://api.x/y', headers: { authorization: 'secret' } };
  const s = serializeError(e);
  assert.equal(s.type, 'TypeError');
  assert.equal(s.code, 'E_OUT');
  assert.equal(s.cause.message, 'socket timeout');
  assert.deepEqual(s.response, { status: 502, statusText: 'Bad Gateway', url: 'https://api.x/y' });
  assert.equal(s.config, undefined);
});

test('parseStack handles named, anonymous, async, file:// and Windows frames; marks node_modules not in-app', () => {
  const stack = [
    'TypeError: x',
    '    at findOrder (/app/src/orders.js:12:5)',
    '    at async Promise.all (index 0)',
    '    at /app/src/routes.js:40:7',
    '    at Layer.handle [as handle_request] (/app/node_modules/express/lib/router/layer.js:95:5)',
    '    at new Repo (file:///C:/dev/shop/src/repo.js:3:9)',
    '    at handler (C:\\dev\\shop\\src\\h.js:7:1)',
    '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
  ].join('\n');
  const f = parseStack(stack);
  assert.equal(f[0].fn, 'findOrder');
  assert.equal(f[0].file, '/app/src/orders.js');
  assert.equal(f[0].line, 12);
  assert.equal(f[2].fn, '<anonymous>');
  assert.equal(f[3].inApp, false);
  assert.equal(f[4].fn, 'Repo');
  assert.equal(f[4].file, 'C:/dev/shop/src/repo.js');
  assert.equal(f[5].file, 'C:/dev/shop/src/h.js');
  assert.equal(f[6].inApp, false);
});

test('normalizeMessage strips ids, emails, IPs, numbers but keeps property names', () => {
  assert.equal(normalizeMessage('User 42 not found'), normalizeMessage('User 77 not found'));
  assert.equal(normalizeMessage('order 3f2a1b4c-1111-2222-3333-444455556666 for a@b.co'), 'order <uuid> for <email>');
  assert.equal(normalizeMessage('connect ECONNREFUSED 10.0.0.5:5432'), 'connect ECONNREFUSED <ip>');
  assert.match(normalizeMessage("Cannot read properties of undefined (reading 'tier')"), /'tier'/);
  assert.equal(normalizeMessage('id 507f1f77bcf86cd799439011'), 'id <hex>');
});

test('groupKey: same bug with different ids groups together; different code location does not', () => {
  const st = (fn) => `TypeError: x\n    at ${fn} (/app/src/a.js:1:1)`;
  const a = groupKey({ service: 's', error: { type: 'TypeError', message: 'User 1 missing', stack: st('f') } });
  const b = groupKey({ service: 's', error: { type: 'TypeError', message: 'User 2 missing', stack: st('f') } });
  const c = groupKey({ service: 's', error: { type: 'TypeError', message: 'User 2 missing', stack: st('g') } });
  const d = groupKey({ service: 'other', error: { type: 'TypeError', message: 'User 2 missing', stack: st('f') } });
  assert.equal(a.fingerprint, b.fingerprint);
  assert.notEqual(a.fingerprint, c.fingerprint);
  assert.notEqual(a.fingerprint, d.fingerprint);
  assert.equal(a.culprit, 'f (src/a.js:1)');
  const custom = groupKey({ service: 's', fingerprint: ['x'], error: { message: 'any' } });
  assert.equal(custom.fingerprint, groupKey({ service: 's', fingerprint: 'x', error: { message: 'other' } }).fingerprint);
  assert.match(groupKey({ service: 's', message: 'Charge failed', error: { type: 'Error', message: 'boom' } }).title, /^Charge failed → Error: boom/);
  assert.equal(groupKey({ service: 's', kind: 'request-error', message: 'GET /x failed', error: { type: 'Error', message: 'boom' } }).title, 'Error: boom');
});

function capLogger(extra = {}) {
  const mem = new MemoryTransport();
  const logger = createLogger({ service: 'svc', env: 'test', console: false, transports: [mem], ...extra });
  return { logger, mem };
}

test('logger normalizes every error call style into record.error', async () => {
  const { logger, mem } = capLogger();
  const e = new RangeError('bad 7');
  e.code = 'E_R';
  logger.error(e);
  logger.error('Charge failed', e);
  logger.error('Charge failed', { err: e, orderId: 9 });
  logger.error('With error key', { error: e });
  logger.child({ module: 'm' }).error(e);
  logger.warn('plain warning');
  await logger.flush();
  const r = mem.records;
  assert.equal(r.length, 6);
  for (const x of r.slice(0, 5)) {
    assert.equal(x.error.type, 'RangeError');
    assert.equal(x.error.message, 'bad 7');
    assert.match(x.error.stack, /RangeError: bad 7/);
  }
  assert.equal(r[0].message, 'bad 7');
  assert.equal(r[1].message, 'Charge failed', 'winston merged message is undone');
  assert.equal(r[1].error.code, 'E_R');
  assert.equal(r[1].code, undefined, 'error props not duplicated at top level');
  assert.equal(r[2].orderId, 9);
  assert.equal(r[4].module, 'm');
  assert.equal(r[5].error, undefined);
  for (const x of r) { assert.equal(x.service, 'svc'); assert.equal(x.env, 'test'); assert.ok(x.timestamp); }
});

test('logger adds async request context and user, and redacts fields + message', async () => {
  const { logger, mem } = capLogger();
  await runWithContext({ requestId: 'req-1', method: 'GET' }, async () => {
    setUser({ id: 7, email: 'a@b.c', password: 'nope' });
    await new Promise((r) => setTimeout(r, 5));
    logger.info('token=abc123 used', { body: { password: 'x', card: '4242424242424242' } });
  });
  logger.info('outside');
  await logger.flush();
  const [a, b] = mem.records;
  assert.equal(a.requestId, 'req-1');
  assert.deepEqual(a.user, { id: 7, email: 'a@b.c' });
  assert.equal(a.message, 'token=[REDACTED] used');
  assert.equal(a.body.password, '[REDACTED]');
  assert.equal(a.body.card, '[CARD]');
  assert.equal(b.requestId, undefined);
});

test('captureException and level filtering', async () => {
  const { logger, mem } = capLogger({ level: 'warn' });
  logger.info('hidden');
  logger.captureException(new Error('caught'), { jobId: 3 });
  logger.captureException('string failure');
  await logger.flush();
  assert.equal(mem.records.length, 2);
  assert.equal(mem.records[0].jobId, 3);
  assert.equal(mem.records[1].error.message, 'string failure');
});

test('loggerOptionsFromEnv wires destinations only when configured', () => {
  const o = loggerOptionsFromEnv({ SERVICE_NAME: 'api', NODE_ENV: 'production', LOGTAIL_SOURCE_TOKEN: 't', SENTRY_DSN: 'https://k@o1.ingest.sentry.io/42', LOG_DIR: 'logs', SENTRY_MAX_PER_MIN: '5' });
  assert.equal(o.service, 'api');
  assert.equal(o.level, 'info');
  assert.equal(o.format, 'json');
  assert.equal(o.logtail.level, 'info');
  assert.equal(o.sentry.maxPerMinute, 5);
  assert.match(o.sentry.spoolFile, /spool[\\/]sentry\.jsonl$/);
  assert.equal(o.collector, false);
  const dev = loggerOptionsFromEnv({});
  assert.equal(dev.format, 'pretty');
  assert.equal(dev.logtail, false);
});
