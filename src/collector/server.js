// Collector + dashboard: POST /api/ingest from every service, issues/logs API, live tail (SSE),
// Prometheus /metrics, /health, and the single-page dashboard.
import { EventEmitter } from 'node:events';
import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { openStore } from './store.js';
import { createAlerter } from './alerts.js';
import { buildDigest, summarize, digestMarkdown, digestHtml } from './report.js';
import { explainIssue } from '../insights.js';
import { LEVELS } from '../config.js';

const DASHBOARD_FILE = fileURLToPath(new URL('./dashboard.html', import.meta.url));
const MAX_RECORDS = 1_000;

const sha = (s) => createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => timingSafeEqual(sha(a), sha(b));

/** Accepts {logs:[...]}, [...], a single record, or NDJSON text. */
export function parseIngestBody(body) {
  if (typeof body === 'string') {
    const out = [];
    for (const line of body.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try { out.push(JSON.parse(t)); } catch { out.push(null); }
    }
    return out;
  }
  if (Array.isArray(body)) return body;
  if (body && Array.isArray(body.logs)) return body.logs;
  if (body && typeof body === 'object' && Object.keys(body).length) return [body];
  return [];
}

/**
 * @param {ReturnType<import('../config.js').collectorSettingsFromEnv>} settings
 * @param {{store?, ai?, fetchImpl?, now?, log?: (level:string,msg:string)=>void}} deps
 */
export function createCollector(settings, { store, ai = null, fetchImpl = fetch, now = () => Date.now(), log = () => {} } = {}) {
  const db = store || openStore(settings.dbFile);
  const alerter = createAlerter(settings.alerts, { store: db, publicUrl: settings.publicUrl, fetchImpl, now, log });
  const bus = new EventEmitter();
  bus.setMaxListeners(200);
  const counters = { ingested: Object.fromEntries(Object.keys(LEVELS).map((l) => [l, 0])), rejected: 0, requests: 0, unauthorized: 0, alertsSent: 0 };
  const explaining = new Set();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback, linklocal, uniquelocal');

  const ingestAuth = (req, res, next) => {
    if (!settings.ingestTokens.length) return next();
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7).trim() : String(req.headers['x-ingest-token'] || '');
    if (token && settings.ingestTokens.some((t) => safeEqual(t, token))) return next();
    counters.unauthorized++;
    res.status(401).json({ error: 'invalid ingest token' });
  };

  const dashAuth = (req, res, next) => {
    if (!settings.dashboardPassword) return next();
    const h = req.headers.authorization || '';
    if (h.startsWith('Basic ')) {
      const [user, ...rest] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
      if (safeEqual(user, settings.dashboardUser) && safeEqual(rest.join(':'), settings.dashboardPassword)) return next();
    }
    res.set('WWW-Authenticate', 'Basic realm="logtrack", charset="UTF-8"').status(401).send('Authentication required');
  };

  app.get('/health', (_req, res) => {
    try { db.db.prepare('SELECT 1').get(); res.json({ ok: true, uptimeSec: Math.round(process.uptime()), alertChannels: alerter.channels }); }
    catch (err) { res.status(503).json({ ok: false, error: err.message }); }
  });

  app.get('/metrics', dashAuth, (_req, res) => {
    const open = db.db.prepare("SELECT COUNT(*) n FROM issues WHERE status = 'open'").get().n;
    const lines = [
      '# HELP logtrack_ingested_total Log records accepted by level', '# TYPE logtrack_ingested_total counter',
      ...Object.entries(counters.ingested).map(([l, n]) => `logtrack_ingested_total{level="${l}"} ${n}`),
      '# TYPE logtrack_rejected_total counter', `logtrack_rejected_total ${counters.rejected}`,
      '# TYPE logtrack_unauthorized_total counter', `logtrack_unauthorized_total ${counters.unauthorized}`,
      '# TYPE logtrack_alerts_sent_total counter', `logtrack_alerts_sent_total ${counters.alertsSent}`,
      '# TYPE logtrack_open_issues gauge', `logtrack_open_issues ${open}`,
    ];
    res.type('text/plain; version=0.0.4').send(`${lines.join('\n')}\n`);
  });

  const bodyLimit = `${settings.maxBodyMb || 5}mb`;
  app.post('/api/ingest', ingestAuth,
    express.json({ limit: bodyLimit, type: ['application/json', 'application/*+json'] }),
    express.text({ limit: bodyLimit, type: ['text/plain', 'application/x-ndjson', 'application/ndjson'] }),
    async (req, res) => {
      counters.requests++;
      const records = parseIngestBody(req.body);
      if (!records.length) return res.status(400).json({ error: 'no log records in body (expected {logs:[...]}, an array, or NDJSON)' });
      if (records.length > MAX_RECORDS) return res.status(413).json({ error: `max ${MAX_RECORDS} records per request` });
      let result;
      try { result = db.ingest(records, { now: now() }); }
      catch (err) { log('error', `ingest failed: ${err.message}`); return res.status(500).json({ error: 'storage error' }); }
      counters.rejected += result.rejected;
      for (const r of result.saved) counters.ingested[r.level] = (counters.ingested[r.level] || 0) + 1;
      res.status(202).json({ accepted: result.accepted, rejected: result.rejected, newIssues: result.events.filter((e) => e.kind === 'new').length });
      if (result.saved.length) bus.emit('logs', result.saved);
      // after the response: alerts and optional AI explanations never slow down producers
      alerter.process(result).then((sent) => { counters.alertsSent += sent.length; }).catch((err) => log('warn', `alerting failed: ${err.message}`));
      if (settings.aiExplain && ai) for (const e of result.events) if (e.kind === 'new') runExplain(e.issueId).catch(() => {});
    });

  async function runExplain(id, force = false) {
    const raw = db.getIssue(id, { now: now(), events: 0 });
    if (!raw) return null;
    if (raw.insight && !force) return { insight: raw.insight, source: raw.insightSource, cached: true };
    if (explaining.has(id)) return { insight: raw.insight, source: raw.insightSource, pending: true };
    explaining.add(id);
    try {
      const r = await explainIssue(raw, { ai, onError: (err) => log('warn', `AI explain failed, using rules: ${err.message}`) });
      db.saveInsight(id, r.insight, r.source, now());
      return r;
    } finally { explaining.delete(id); }
  }

  const api = express.Router();
  api.use(dashAuth, express.json({ limit: '100kb' }));
  const qn = (v) => (v === undefined || v === '' ? undefined : v);

  api.get('/stats', (req, res) => res.json(db.stats({ hours: Math.min(24 * 90, Number(req.query.hours) || 24), service: qn(req.query.service), now: now() })));
  api.get('/services', (_req, res) => res.json(db.services()));
  api.get('/logs', (req, res) => {
    const { level, service, env, q, requestId, issueId, kind, since, until, beforeId, limit } = req.query;
    res.json(db.queryLogs({ level: qn(level), service: qn(service), env: qn(env), q: qn(q), requestId: qn(requestId), issueId: qn(issueId), kind: qn(kind), since: qn(since), until: qn(until), beforeId: qn(beforeId), limit: qn(limit) }));
  });
  api.get('/issues', (req, res) => res.json(db.listIssues({ status: qn(req.query.status) || 'open', service: qn(req.query.service), env: qn(req.query.env), q: qn(req.query.q), sort: qn(req.query.sort), limit: qn(req.query.limit), now: now() })));
  api.get('/issues/:id', (req, res) => {
    const issue = db.getIssue(req.params.id, { now: now() });
    return issue ? res.json(issue) : res.status(404).json({ error: 'issue not found' });
  });
  api.post('/issues/:id/status', (req, res) => {
    try {
      const issue = db.setIssueStatus(req.params.id, req.body?.status, now());
      return issue ? res.json(issue) : res.status(404).json({ error: 'issue not found' });
    } catch (err) { return res.status(400).json({ error: err.message }); }
  });
  api.post('/issues/:id/explain', async (req, res) => {
    const r = await runExplain(Number(req.params.id), Boolean(req.body?.force));
    return r ? res.json(r) : res.status(404).json({ error: 'issue not found' });
  });
  api.get('/digest', async (req, res) => {
    const d = buildDigest(db, { hours: Number(req.query.hours) || 24, service: qn(req.query.service), now: now() });
    const summary = await summarize(d, { ai: req.query.ai === '0' ? null : ai });
    if (req.query.format === 'md') return res.type('text/markdown').send(digestMarkdown(d, summary));
    if (req.query.format === 'html') return res.type('html').send(digestHtml(d, summary, { publicUrl: settings.publicUrl }));
    return res.json({ ...d, summary });
  });
  api.post('/alerts/test', async (_req, res) => {
    if (!alerter.channels.length) return res.status(400).json({ error: 'no alert channel configured' });
    res.json(await alerter.test());
  });
  api.get('/stream', (req, res) => {
    const minLvl = LEVELS[req.query.level] ?? LEVELS.silly;
    const service = qn(req.query.service);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write(': connected\n\n');
    const onLogs = (logs) => {
      const pick = logs.filter((l) => (LEVELS[l.level] ?? 2) <= minLvl && (!service || l.service === service));
      if (pick.length) res.write(`data: ${JSON.stringify(pick)}\n\n`);
    };
    bus.on('logs', onLogs);
    const hb = setInterval(() => res.write(': ping\n\n'), 20_000);
    req.on('close', () => { clearInterval(hb); bus.off('logs', onLogs); });
  });
  app.use('/api', api);

  app.get('/', dashAuth, (_req, res) => {
    res.set('cache-control', 'no-store').set('content-security-policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:");
    res.type('html').send(fs.readFileSync(DASHBOARD_FILE, 'utf8'));
  });

  app.use((err, _req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) log('error', `collector error: ${err.message}`);
    res.status(status).json({ error: status === 413 ? 'payload too large' : status < 500 ? err.message : 'internal error' });
  });

  let pruneTimer = null;
  function startMaintenance() {
    const run = () => { try { const r = db.prune(settings.retentionDays, now()); if (r.logs) log('info', `pruned ${r.logs} logs older than ${settings.retentionDays} days`); } catch (err) { log('warn', `prune failed: ${err.message}`); } };
    run();
    pruneTimer = setInterval(run, 6 * 3_600_000);
    pruneTimer.unref();
  }

  function listen(port = settings.port, host = settings.host) {
    return new Promise((resolve, reject) => {
      const server = app.listen(port, host, () => resolve(server));
      server.on('error', reject);
    });
  }

  return {
    app, store: db, alerter, bus, counters, listen, startMaintenance, runExplain,
    close() { clearInterval(pruneTimer); bus.removeAllListeners(); db.close(); },
  };
}
