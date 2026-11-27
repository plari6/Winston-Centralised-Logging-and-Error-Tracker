import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createCollector, parseIngestBody } from '../src/collector/server.js';
import { openStore, normalizeRecord } from '../src/collector/store.js';
import { collectorSettingsFromEnv } from '../src/config.js';
import { buildDigest, summarize, digestMarkdown, digestHtml, ruleSummary } from '../src/collector/report.js';
import { createChannels, formatAlert } from '../src/collector/alerts.js';
import { ruleInsight, explainIssue, parseInsight } from '../src/insights.js';
import { createLogger } from '../src/logger.js';
import { createLLMRouter } from '../src/ai/index.js';
import { fakeServer, wait } from './helpers.js';

const errRec = (msg, extra = {}) => ({
  timestamp: new Date().toISOString(), level: 'error', service: 'shop', env: 'production', message: 'GET /orders/:id failed', kind: 'request-error',
  error: { type: 'TypeError', message: msg, stack: `TypeError: ${msg}\n    at findOrder (/app/src/orders.js:12:5)\n    at /app/node_modules/express/router.js:1:1` },
  route: '/orders/:id', method: 'GET', ...extra,
});

async function start(envOver = {}, deps = {}) {
  const settings = collectorSettingsFromEnv({ DB_FILE: ':memory:', INGEST_TOKENS: 'tok', DASHBOARD_PASSWORD: 'pw', ALERT_SPIKE_COUNT: '5', ...envOver });
  const store = openStore(':memory:');
  const c = createCollector(settings, { store, ...deps });
  const server = await c.listen(0, '127.0.0.1');
  const url = `http://127.0.0.1:${server.address().port}`;
  const auth = { authorization: `Basic ${Buffer.from('admin:pw').toString('base64')}` };
  const ingest = (logs, token = 'tok') => fetch(`${url}/api/ingest`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ logs }) });
  const get = (p) => fetch(`${url}${p}`, { headers: auth }).then((r) => r.json());
  return { c, store, url, auth, ingest, get, close: async () => { await new Promise((r) => { server.closeAllConnections(); server.close(r); }); c.close(); } };
}

test('parseIngestBody accepts {logs}, arrays, single objects and NDJSON', () => {
  assert.equal(parseIngestBody({ logs: [{}, {}] }).length, 2);
  assert.equal(parseIngestBody([{ a: 1 }]).length, 1);
  assert.equal(parseIngestBody({ message: 'x' }).length, 1);
  assert.equal(parseIngestBody('{"a":1}\n\n{"b":2}\nnot json').length, 3);
  assert.equal(parseIngestBody({}).length, 0);
});

test('normalizeRecord: levels, timestamps (seconds/ms/ISO/future), size cap', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(normalizeRecord({ level: 'warning', message: 'x' }, now).level, 'warn');
  assert.equal(normalizeRecord({ level: 'fatal', message: 'x' }, now).lvl, 0);
  assert.equal(normalizeRecord({ time: now / 1000 }, now).ts, now);
  assert.equal(normalizeRecord({ dt: '2025-12-31T23:00:00Z' }, now).ts, now - 3_600_000);
  assert.equal(normalizeRecord({ timestamp: '2030-01-01' }, now).ts, now, 'future clock skew clamped');
  assert.ok(normalizeRecord({ blob: 'x'.repeat(50_000), error: { message: 'm', stack: 's' } }, now).data.length < 33_000);
  assert.equal(normalizeRecord('nope', now), null);
});

test('ingest requires a token; dashboard API requires basic auth', async () => {
  const t = await start();
  assert.equal((await t.ingest([{ message: 'x' }], 'wrong')).status, 401);
  assert.equal((await t.ingest([{ message: 'x' }])).status, 202);
  assert.equal((await fetch(`${t.url}/api/logs`)).status, 401);
  assert.equal((await fetch(`${t.url}/`)).status, 401);
  const page = await fetch(`${t.url}/`, { headers: t.auth });
  assert.match(await page.text(), /logtrack/);
  assert.equal((await fetch(`${t.url}/health`)).status, 200);
  assert.equal((await fetch(`${t.url}/api/ingest`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer tok' }, body: '{}' })).status, 400);
  await t.close();
});

test('errors are grouped into issues with counts, affected users, culprit; logs are searchable', async () => {
  const t = await start();
  const r = await t.ingest([
    errRec('Cannot read properties of undefined (reading \'tier\') for order 11', { user: { id: 'u1' }, requestId: 'r1' }),
    errRec('Cannot read properties of undefined (reading \'tier\') for order 12', { user: { id: 'u2' } }),
    errRec('Cannot read properties of undefined (reading \'tier\') for order 13', { user: { id: 'u1' } }),
    { level: 'info', service: 'shop', message: 'order loaded', requestId: 'r1' },
    { level: 'http', service: 'shop', kind: 'http', route: '/orders/:id', status: 200, durationMs: 12, message: 'GET' },
  ]);
  assert.deepEqual(await r.json(), { accepted: 5, rejected: 0, newIssues: 1 });
  const issues = await t.get('/api/issues');
  assert.equal(issues.length, 1);
  const i = issues[0];
  assert.equal(i.count, 3);
  assert.equal(i.users, 2);
  assert.equal(i.culprit, 'findOrder (src/orders.js:12)');
  assert.equal(i.title, "TypeError: Cannot read properties of undefined (reading 'tier') for order 11");
  const detail = await t.get(`/api/issues/${i.id}`);
  assert.equal(detail.recent.length, 3);
  assert.equal(detail.sample.route, '/orders/:id', 'sample keeps column fields for context + diagnosis');
  assert.equal(detail.sample.kind, 'request-error');
  assert.equal(detail.hourly.reduce((a, b) => a + b, 0), 3);
  assert.equal((await t.get('/api/logs?requestId=r1')).length, 2);
  assert.equal((await t.get('/api/logs?level=error')).length, 3);
  assert.equal((await t.get('/api/logs?q=loaded'))[0].message, 'order loaded');
  const stats = await t.get('/api/stats?hours=24');
  assert.equal(stats.byLevel.error, 3);
  assert.equal(stats.http.requests, 1);
  assert.equal(stats.http.routes[0].p95, 12);
  await t.close();
});

test('alerts: new issue once, spike after threshold, regression after resolve, nothing for ignored', async () => {
  const slack = await fakeServer();
  const t = await start({ SLACK_WEBHOOK_URL: `${slack.url}/hook`, ALERT_SPIKE_COUNT: '4', PUBLIC_URL: 'https://logs.example' });
  await t.ingest([errRec('db down')]);
  await wait(50);
  assert.equal(slack.calls.length, 1);
  assert.match(slack.calls[0].json.text, /New error in shop/);
  assert.match(JSON.stringify(slack.calls[0].json.blocks), /https:\/\/logs\.example\/#\/issues\/1/);
  await t.ingest([errRec('db down'), errRec('db down'), errRec('db down')]);
  await wait(50);
  assert.equal(slack.calls.length, 2);
  assert.match(slack.calls[1].json.text, /spike/i);
  await t.ingest([errRec('db down')]);
  await wait(50);
  assert.equal(slack.calls.length, 2, 'spike cooldown');
  await fetch(`${t.url}/api/issues/1/status`, { method: 'POST', headers: { ...t.auth, 'content-type': 'application/json' }, body: '{"status":"resolved"}' });
  await wait(5);
  await t.ingest([errRec('db down')]);
  await wait(50);
  assert.equal(slack.calls.length, 3);
  assert.match(slack.calls[2].json.text, /Regression/);
  const issue = await t.get('/api/issues/1');
  assert.equal(issue.status, 'open');
  assert.equal(issue.regressions, 1);
  await fetch(`${t.url}/api/issues/1/status`, { method: 'POST', headers: { ...t.auth, 'content-type': 'application/json' }, body: '{"status":"ignored"}' });
  await t.ingest([errRec('another bug', { error: { type: 'X', message: 'other', stack: 'X: other\n    at g (/app/src/g.js:1:1)' } })]);
  await wait(50);
  assert.equal(slack.calls.length, 4, 'the other new issue alerts');
  const ignoredAgain = await t.ingest(Array.from({ length: 6 }, () => errRec('db down')));
  assert.equal(ignoredAgain.status, 202);
  await wait(50);
  assert.equal(slack.calls.length, 4, 'ignored issue never alerts');
  await t.close();
  await slack.close();
});

test('alert channels: Discord embed, Telegram HTML escaping, signed webhook', async () => {
  const srv = await fakeServer();
  const ch = createChannels({ discordWebhookUrl: `${srv.url}/d`, telegramBotToken: 'T', telegramChatId: '1,2', telegramApiBase: srv.url, webhookUrl: `${srv.url}/w`, webhookSecret: 's3cret' });
  const issue = { id: 9, service: 'api', env: 'prod', title: 'Error: <b>x</b>', culprit: 'f (a.js:1)', count: 3, users: 1, firstSeen: new Date().toISOString(), sample: {} };
  const alert = { kind: 'new', issue };
  const f = formatAlert(alert);
  for (const c of ch) await c.send(f, 'new', alert);
  const d = srv.calls.find((c) => c.url === '/d');
  assert.match(d.json.embeds[0].title, /New error in api/);
  const tg = srv.calls.filter((c) => c.url === '/botT/sendMessage');
  assert.equal(tg.length, 2);
  assert.match(tg[0].json.text, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.equal(tg[0].json.parse_mode, 'HTML');
  const w = srv.calls.find((c) => c.url === '/w');
  const ts = w.headers['x-logtrack-timestamp'];
  assert.equal(w.headers['x-logtrack-signature'], `sha256=${createHmac('sha256', 's3cret').update(`${ts}.${w.raw}`).digest('hex')}`);
  assert.equal(w.json.issue.id, 9);
  await srv.close();
});

test('end-to-end: Winston logger -> CollectorTransport -> collector -> issue + live SSE stream', async () => {
  const t = await start();
  const ctrl = new AbortController();
  const sse = await fetch(`${t.url}/api/stream?level=warn`, { headers: t.auth, signal: ctrl.signal });
  const reader = sse.body.getReader();
  const logger = createLogger({ service: 'billing', env: 'production', console: false, collector: { url: t.url, token: 'tok', level: 'http' }, flushIntervalMs: 60_000 });
  logger.info('started');
  logger.error('Invoice sync failed', { err: Object.assign(new Error('Request failed with status code 429'), { code: 'ERR_BAD_RESPONSE' }), user: { id: 'acct-1' } });
  await logger.flush();
  assert.equal(logger.shippingStats().collector.sent, 2);
  const issues = await t.get('/api/issues');
  assert.equal(issues.length, 1);
  assert.equal(issues[0].service, 'billing');
  assert.equal(issues[0].title, 'Invoice sync failed → Error: Request failed with status code 429');
  let text = '';
  while (!text.includes('data:')) text += new TextDecoder().decode((await reader.read()).value);
  const pushed = JSON.parse(text.slice(text.indexOf('data: ') + 6).split('\n')[0]);
  assert.equal(pushed.length, 1, 'info filtered out by level=warn');
  assert.equal(pushed[0].level, 'error');
  ctrl.abort();
  logger.close();
  await t.close();
});

test('metrics, prune and digest (markdown / html / rules summary)', async () => {
  const t = await start();
  const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
  await t.ingest([{ timestamp: old, level: 'info', service: 'shop', message: 'ancient' }, errRec('ECONNREFUSED 10.0.0.1:5432', { error: { type: 'Error', message: 'connect ECONNREFUSED 10.0.0.1:5432', code: 'ECONNREFUSED', stack: 'Error: connect ECONNREFUSED\n    at q (/app/src/db.js:3:3)' } }),
    { level: 'http', kind: 'http', service: 'shop', route: '/r', status: 503, durationMs: 1500, message: 'GET /r' }]);
  const metrics = await fetch(`${t.url}/metrics`, { headers: t.auth }).then((r) => r.text());
  assert.match(metrics, /logtrack_ingested_total\{level="error"\} 1/);
  assert.match(metrics, /logtrack_open_issues 1/);
  const d = buildDigest(t.store, { hours: 24 });
  assert.equal(d.newIssues.length, 1);
  assert.equal(d.failingRoutes[0].route, '/r');
  assert.match(ruleSummary(d), /1 new issue/);
  const md = digestMarkdown(d, { text: 'summary here', source: 'rules' });
  assert.match(md, /# Error digest/);
  assert.match(md, /refused the connection/);
  assert.match(digestHtml(d, null), /<table>/);
  const md2 = await fetch(`${t.url}/api/digest?format=md&ai=0`, { headers: t.auth }).then((r) => r.text());
  assert.match(md2, /Top issues/);
  const pr = t.store.prune(14);
  assert.equal(pr.logs, 1);
  await t.close();
});

test('insights: rules diagnose common failures; AI result is validated; AI failure falls back to rules', async () => {
  const issue = { title: 'Error: connect ECONNREFUSED 10.0.0.1:5432', type: 'Error', culprit: 'q (src/db.js:3)', count: 30, users: 60, sample: { route: '/checkout', error: { message: 'connect ECONNREFUSED' } } };
  const r = ruleInsight(issue);
  assert.equal(r.severity, 'critical');
  assert.match(r.likelyCause, /refused/);
  assert.match(r.customerImpact, /60 affected user/);
  const nullBug = ruleInsight({ title: "TypeError: Cannot read properties of undefined (reading 'x')", sample: { route: '/checkout' } });
  assert.equal(nullBug.severity, 'high', 'checkout route raises severity');
  assert.match(ruleInsight({ title: 'PaymentError: x', sample: { error: { message: 'x', cause: { message: 'Request timed out' } } } }).likelyCause, /too long/, 'cause chain is checked');

  const good = '```json\n{"summary":"DB unreachable","likelyCause":"Postgres is down","suggestedFix":"Restart it and add retries","severity":"CRITICAL","customerImpact":"checkout"}\n```';
  assert.equal(parseInsight(good).severity, 'critical');
  assert.throws(() => parseInsight('{"summary":"x"}'));

  const calls = [];
  const ai = createLLMRouter({
    chain: [{ provider: 'bad', model: 'm1' }, { provider: 'good', model: 'm2' }],
    providers: {
      bad: { configured: true, complete: async () => { calls.push('bad'); return { text: 'not json' }; } },
      good: { configured: true, complete: async () => { calls.push('good'); return { text: good }; } },
    },
  });
  const viaAi = await explainIssue(issue, { ai });
  assert.equal(viaAi.source, 'ai:good:m2');
  assert.deepEqual(calls, ['bad', 'good'], 'invalid JSON moves on to the next model');
  const down = createLLMRouter({ chain: [{ provider: 'x', model: 'y' }], providers: { x: { configured: true, complete: async () => { throw Object.assign(new Error('overloaded'), { status: 503 }); } } } });
  const fallback = await explainIssue(issue, { ai: down });
  assert.equal(fallback.source, 'rules');
  assert.match(fallback.insight.likelyCause, /refused/);
  const s = await summarize({ hours: 24, stats: { total: 0, byLevel: {}, http: { requests: 0 } }, newIssues: [], regressed: [], topIssues: [], slowRoutes: [] }, { ai: down });
  assert.equal(s.source, 'rules');
  assert.match(s.text, /No logs received/);
});

test('explain endpoint caches the diagnosis on the issue', async () => {
  const t = await start({}, { ai: null });
  await t.ingest([errRec('jwt expired', { route: '/profile', error: { type: 'TokenExpiredError', message: 'jwt expired', stack: 'TokenExpiredError: jwt expired\n    at v (/app/src/auth.js:1:1)' } })]);
  const r = await fetch(`${t.url}/api/issues/1/explain`, { method: 'POST', headers: { ...t.auth, 'content-type': 'application/json' }, body: '{}' }).then((x) => x.json());
  assert.equal(r.source, 'rules');
  assert.equal(r.insight.severity, 'low');
  const again = await fetch(`${t.url}/api/issues/1/explain`, { method: 'POST', headers: { ...t.auth, 'content-type': 'application/json' }, body: '{}' }).then((x) => x.json());
  assert.equal(again.cached, true);
  assert.equal((await t.get('/api/issues/1')).insight.severity, 'low');
  await t.close();
});
