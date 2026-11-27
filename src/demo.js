// Offline demo: collector + dashboard, a fake Slack webhook, and two instrumented services
// ("shop-api" Express app and "billing-worker" cron job) producing realistic failures:
// database outage (spike), payment timeouts, a null-property bug, card declines (4xx), slow report.
import http from 'node:http';
import express from 'express';
import { createCollector } from './collector/server.js';
import { openStore } from './collector/store.js';
import { collectorSettingsFromEnv } from './config.js';
import { createLogger } from './logger.js';
import { requestContext, httpLogger, errorHandler, traceJob } from './express.js';
import { setUser } from './context.js';

/** Records every webhook POST (stands in for Slack/Discord/Telegram in demos and tests). */
export function startFakeWebhook() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let json = null;
      try { json = JSON.parse(body); } catch { /* keep raw */ }
      calls.push({ url: req.url, headers: req.headers, body: json ?? body });
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}/hook`, calls, close: () => new Promise((r) => server.close(r)) })));
}

// ---------- the "client's app": real code paths so stack traces and culprits are real ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = { dbDown: false };

class PaymentProviderError extends Error {
  constructor(message, opts) { super(message, opts); this.name = 'PaymentProviderError'; }
}

const db = {
  async query(sql, params = []) {
    await sleep(2 + Math.random() * 8);
    if (state.dbDown) {
      const err = new Error('connect ECONNREFUSED 10.0.4.17:5432');
      Object.assign(err, { code: 'ECONNREFUSED', errno: -111, syscall: 'connect', address: '10.0.4.17', port: 5432 });
      throw err;
    }
    return { rows: [{ id: params[0] ?? 1 }] };
  },
};

async function findOrder(id) {
  await db.query('SELECT * FROM orders WHERE id = $1', [id]);
  // bug: guest orders have no customer record
  const order = { id, total: 49.9, customer: id % 7 === 0 ? undefined : { email: `buyer${id}@example.com`, tier: 'gold' } };
  return { id: order.id, total: order.total, tier: order.customer.tier };
}

async function chargeCard(amount, card) {
  await sleep(5 + Math.random() * 20);
  if (card === '4000000000000002') {
    const err = new Error('Your card was declined.');
    Object.assign(err, { status: 402, code: 'card_declined', expose: true });
    throw err;
  }
  if (Math.random() < 0.25) {
    const cause = new Error('Request to api.payments.example timed out after 10000ms');
    cause.name = 'TimeoutError';
    throw new PaymentProviderError(`Payment provider unavailable while charging ${amount} EUR`, { cause });
  }
  return { id: `ch_${Math.random().toString(36).slice(2, 10)}` };
}

export function createShopApp(logger) {
  const app = express();
  app.use(express.json());
  app.use(requestContext());
  app.use(httpLogger(logger, { slowMs: 800 }));
  app.use((req, _res, next) => { const uid = req.headers['x-user-id']; if (uid) { req.user = { id: uid }; setUser(req.user); } next(); });
  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.get('/products', async (_req, res) => { await db.query('SELECT * FROM products'); res.json([{ id: 1, name: 'Desk lamp' }]); });
  app.get('/orders/:id', async (req, res) => res.json(await findOrder(Number(req.params.id))));
  app.post('/checkout', async (req, res) => {
    const { amount = 49.9, card = '4242424242424242' } = req.body || {};
    logger.info('Checkout started', { amount, card });
    const charge = await chargeCard(amount, card);
    logger.info('Payment captured', { chargeId: charge.id, amount });
    res.status(201).json({ ok: true, chargeId: charge.id });
  });
  app.get('/reports/sales', async (_req, res) => { await sleep(850 + Math.random() * 400); res.json({ total: 1234 }); });
  app.use(errorHandler(logger));
  return app;
}

const syncInvoices = traceJob('invoice-sync', async function invoiceSyncJob(logger, n) {
  logger.info('Invoice sync started', { batch: n });
  if (n % 3 === 0) {
    const err = new Error('Request failed with status code 429');
    err.response = { status: 429, statusText: 'Too Many Requests' };
    err.config = { url: 'https://api.accounting.example/v2/invoices' };
    logger.error('Invoice sync failed', { err, batch: n });
    return;
  }
  logger.info('Invoice sync finished', { batch: n, invoices: 12 + n });
});

/** Synthetic past 24 h so the dashboard chart has history on first open. */
export function backfill(store, now = Date.now()) {
  const recs = [];
  for (let h = 24; h >= 1; h--) {
    const base = now - h * 3_600_000;
    const busy = 20 + Math.round(15 * Math.sin((h / 24) * Math.PI * 2) + 15);
    for (let i = 0; i < busy; i++) {
      const route = ['/products', '/orders/:id', '/checkout', '/reports/sales'][i % 4];
      const dur = route === '/reports/sales' ? 700 + Math.random() * 600 : 10 + Math.random() * 90;
      recs.push({ timestamp: new Date(base + i * 60_000).toISOString(), level: 'http', service: 'shop-api', env: 'production', kind: 'http', method: route === '/checkout' ? 'POST' : 'GET', route, status: 200, durationMs: Math.round(dur), message: `GET ${route} 200` });
    }
    if (h % 5 === 0) recs.push({ timestamp: new Date(base + 1_800_000).toISOString(), level: 'warn', service: 'shop-api', env: 'production', message: 'Cache miss rate above 40%' });
    if (h % 6 === 0) recs.push({ timestamp: new Date(base + 900_000).toISOString(), level: 'info', service: 'billing-worker', env: 'production', message: 'Invoice sync finished', job: 'invoice-sync' });
  }
  for (let i = 0; i < recs.length; i += 500) store.ingest(recs.slice(i, i + 500), { now });
  return recs.length;
}

/**
 * @param {{port?:number, dbFile?:string, requests?:number, quiet?:boolean, env?:object, log?:Function, backfill?:boolean}} o
 */
export async function runDemo({ port = 4600, dbFile = 'data/demo.db', requests = 120, env = process.env, log = console.log, backfill: doBackfill = true } = {}) {
  const hook = await startFakeWebhook();
  const settings = collectorSettingsFromEnv({ ...env, PORT: String(port), DB_FILE: dbFile, INGEST_TOKENS: 'demo-token', DASHBOARD_PASSWORD: '', ALERT_SPIKE_COUNT: '10', ALERT_SPIKE_WINDOW_MIN: '5' });
  const realAlerts = Boolean(settings.alerts.slackWebhookUrl || settings.alerts.discordWebhookUrl || settings.alerts.telegramBotToken || settings.alerts.teamsWebhookUrl || settings.alerts.webhookUrl);
  if (!realAlerts) settings.alerts.slackWebhookUrl = hook.url;
  const store = openStore(dbFile);
  const collector = createCollector(settings, { store, log: (lv, m) => log(`[collector] ${lv}: ${m}`) });
  const server = await collector.listen(port, '127.0.0.1');
  const base = `http://127.0.0.1:${server.address().port}`;
  if (doBackfill) backfill(store);

  const mk = (service) => createLogger({ service, env: 'production', release: 'demo-1.4.2', level: 'debug', console: false, collector: { url: base, token: 'demo-token', level: 'http' }, flushIntervalMs: 500 });
  const shopLog = mk('shop-api');
  const billingLog = mk('billing-worker');
  const shop = createShopApp(shopLog);
  const shopServer = await new Promise((r) => { const s = shop.listen(0, '127.0.0.1', () => r(s)); });
  const shopUrl = `http://127.0.0.1:${shopServer.address().port}`;

  const call = (method, path, body, user) => fetch(`${shopUrl}${path}`, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-user-id': user } : {}) }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.status, () => 0);
  const statuses = {};
  for (let i = 1; i <= requests; i++) {
    state.dbDown = i > requests * 0.55 && i < requests * 0.75; // outage window -> spike alert
    const user = `user_${(i * 37) % 23}`;
    const r = i % 6;
    let s;
    if (r === 0) s = await call('POST', '/checkout', { amount: 20 + (i % 5) * 10, card: i % 12 === 0 ? '4000000000000002' : '4242 4242 4242 4242' }, user);
    else if (r === 1) s = await call('GET', `/orders/${i}`, null, user);
    else if (r === 2 && i % 4 === 0) s = await call('GET', '/reports/sales', null, user);
    else s = await call('GET', '/products', null, user);
    statuses[s] = (statuses[s] || 0) + 1;
    if (i % 15 === 0) await syncInvoices(billingLog, i / 15);
  }
  state.dbDown = false;
  await Promise.all([shopLog.flush(), billingLog.flush()]);
  await sleep(300); // let alert delivery finish

  const issues = store.listIssues({ status: 'all', sort: 'count' });
  return {
    base, shopUrl, statuses, issues, alerts: hook.calls, realAlerts, store, collector, shipping: shopLog.shippingStats(),
    async stop() {
      await new Promise((r) => shopServer.close(r));
      shopLog.close(); billingLog.close();
      await new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
      collector.close();
      await hook.close();
    },
  };
}
