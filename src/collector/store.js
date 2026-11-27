// SQLite storage for the self-hosted collector (node:sqlite, no native build step).
// logs   : every record (searchable, pruned after RETENTION_DAYS)
// issues : error groups by fingerprint (count, affected users, status, regressions, AI insight)
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { groupKey } from '../fingerprint.js';
import { LEVELS } from '../config.js';

const MAX_DATA = 32 * 1024;
const TOP_LEVEL = new Set(['timestamp', 'dt', 'time', 'level', 'message', 'msg', 'service', 'env', 'requestId', 'route', 'status', 'durationMs', 'kind']);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, level TEXT NOT NULL, lvl INTEGER NOT NULL,
  service TEXT NOT NULL, env TEXT, message TEXT, request_id TEXT, issue_id INTEGER,
  kind TEXT, route TEXT, status INTEGER, duration_ms REAL, user_id TEXT, data TEXT);
CREATE INDEX IF NOT EXISTS logs_ts ON logs(ts);
CREATE INDEX IF NOT EXISTS logs_issue ON logs(issue_id, ts);
CREATE INDEX IF NOT EXISTS logs_req ON logs(request_id);
CREATE INDEX IF NOT EXISTS logs_service ON logs(service, ts);
CREATE INDEX IF NOT EXISTS logs_kind ON logs(kind, ts);
CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE, service TEXT NOT NULL, env TEXT,
  type TEXT, title TEXT NOT NULL, culprit TEXT, level TEXT, status TEXT NOT NULL DEFAULT 'open',
  count INTEGER NOT NULL DEFAULT 0, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
  resolved_at INTEGER, regressions INTEGER NOT NULL DEFAULT 0, last_log_id INTEGER, sample TEXT,
  insight TEXT, insight_source TEXT, insight_at INTEGER);
CREATE INDEX IF NOT EXISTS issues_last ON issues(status, last_seen);
CREATE TABLE IF NOT EXISTS issue_users (issue_id INTEGER NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (issue_id, user_id));
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, kind TEXT NOT NULL, issue_id INTEGER, channel TEXT, ok INTEGER, detail TEXT);
CREATE INDEX IF NOT EXISTS alerts_issue ON alerts(issue_id, kind, ts);
`;

const str = (v, max = 4_000) => {
  if (v === undefined || v === null) return '';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

export function normalizeRecord(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const level = String(raw.level || 'info').toLowerCase();
  const lv = LEVELS[level] ?? (level === 'fatal' || level === 'critical' ? 0 : level === 'warning' ? 1 : 2);
  const tsRaw = raw.timestamp ?? raw.dt ?? raw.time;
  let ts = typeof tsRaw === 'number' ? (tsRaw < 1e12 ? tsRaw * 1000 : tsRaw) : Date.parse(tsRaw);
  if (!Number.isFinite(ts) || ts > now + 5 * 60_000) ts = now; // missing or clock in the future
  const data = {};
  for (const k of Object.keys(raw)) if (!TOP_LEVEL.has(k)) data[k] = raw[k];
  let dataJson = JSON.stringify(data);
  if (dataJson.length > MAX_DATA) {
    const slim = { _truncated: true, error: data.error ? { type: data.error.type, message: str(data.error.message, 2_000), stack: str(data.error.stack, 8_000) } : undefined, keys: Object.keys(data) };
    dataJson = JSON.stringify(slim);
  }
  const userId = data.user && typeof data.user === 'object' ? data.user.id ?? data.user.email : data.userId;
  return {
    ts,
    level: LEVELS[level] !== undefined ? level : Object.keys(LEVELS)[lv],
    lvl: lv,
    service: str(raw.service || 'unknown', 100),
    env: raw.env ? str(raw.env, 50) : null,
    message: str(raw.message ?? raw.msg, 4_000),
    requestId: raw.requestId ? str(raw.requestId, 128) : null,
    kind: raw.kind ? str(raw.kind, 40) : null,
    route: raw.route ? str(raw.route, 300) : null,
    status: Number.isFinite(Number(raw.status)) && raw.status !== null && raw.status !== '' ? Number(raw.status) : null,
    durationMs: Number.isFinite(Number(raw.durationMs)) && raw.durationMs !== null ? Number(raw.durationMs) : null,
    userId: userId === undefined || userId === null ? null : String(userId).slice(0, 200),
    data: dataJson,
    parsed: data,
  };
}

export function openStore(dbFile = 'data/logtrack.db') {
  if (dbFile !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbFile)), { recursive: true });
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);

  const q = {
    insertLog: db.prepare(`INSERT INTO logs (ts, level, lvl, service, env, message, request_id, issue_id, kind, route, status, duration_ms, user_id, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    issueByFp: db.prepare('SELECT * FROM issues WHERE fingerprint = ?'),
    insertIssue: db.prepare(`INSERT INTO issues (fingerprint, service, env, type, title, culprit, level, status, count, first_seen, last_seen, sample)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 0, ?, ?, ?) RETURNING *`),
    bumpIssue: db.prepare(`UPDATE issues SET count = count + 1, last_seen = MAX(last_seen, ?), last_log_id = ?, sample = ?, culprit = COALESCE(culprit, ?) WHERE id = ?`),
    reopen: db.prepare(`UPDATE issues SET status = 'open', regressions = regressions + 1, resolved_at = NULL WHERE id = ?`),
    addUser: db.prepare('INSERT OR IGNORE INTO issue_users (issue_id, user_id) VALUES (?, ?)'),
    issueById: db.prepare('SELECT * FROM issues WHERE id = ?'),
    usersCount: db.prepare('SELECT COUNT(*) AS n FROM issue_users WHERE issue_id = ?'),
    countSince: db.prepare('SELECT COUNT(*) AS n FROM logs WHERE issue_id = ? AND ts >= ?'),
    setStatus: db.prepare('UPDATE issues SET status = ?, resolved_at = ? WHERE id = ?'),
    saveInsight: db.prepare('UPDATE issues SET insight = ?, insight_source = ?, insight_at = ? WHERE id = ?'),
    addAlert: db.prepare('INSERT INTO alerts (ts, kind, issue_id, channel, ok, detail) VALUES (?, ?, ?, ?, ?, ?)'),
    lastAlert: db.prepare("SELECT MAX(ts) AS ts FROM alerts WHERE issue_id IS ? AND kind = ? AND ok = 1 AND channel != 'event'"),
  };

  function tx(fn) {
    db.exec('BEGIN');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (err) { db.exec('ROLLBACK'); throw err; }
  }

  /** Store a batch. Returns accepted count and issue events (new issue / regression) for alerting. */
  function ingest(records, { now = Date.now() } = {}) {
    const events = [];
    const touched = new Set();
    const saved = [];
    let accepted = 0;
    let rejected = 0;
    tx(() => {
      for (const raw of records) {
        const r = normalizeRecord(raw, now);
        if (!r) { rejected++; continue; }
        let issue = null;
        if (r.lvl === 0) {
          // the issue sample keeps the whole record (route, status, requestId) for context + diagnosis
          const sample = JSON.stringify({ message: r.message, requestId: r.requestId ?? undefined, route: r.route ?? undefined, status: r.status ?? undefined, kind: r.kind ?? undefined, ...JSON.parse(r.data) });
          const g = groupKey({ ...r.parsed, kind: r.kind, service: r.service, level: r.level, message: r.message });
          issue = q.issueByFp.get(g.fingerprint);
          if (!issue) {
            issue = q.insertIssue.get(g.fingerprint, r.service, r.env, g.type, g.title, g.culprit, r.level, r.ts, r.ts, sample);
            events.push({ kind: 'new', issueId: issue.id });
          } else if (issue.status === 'resolved' && r.ts >= (issue.resolved_at || 0)) {
            q.reopen.run(issue.id);
            q.addAlert.run(r.ts, 'regression', issue.id, 'event', 1, null);
            events.push({ kind: 'regression', issueId: issue.id });
          }
          const info = q.insertLog.run(r.ts, r.level, r.lvl, r.service, r.env, r.message, r.requestId, issue.id, r.kind, r.route, r.status, r.durationMs, r.userId, r.data);
          q.bumpIssue.run(r.ts, Number(info.lastInsertRowid), sample, g.culprit, issue.id);
          if (r.userId) q.addUser.run(issue.id, r.userId);
          touched.add(issue.id);
          saved.push({ id: Number(info.lastInsertRowid), ...rowOut(r), issueId: issue.id });
        } else {
          const info = q.insertLog.run(r.ts, r.level, r.lvl, r.service, r.env, r.message, r.requestId, null, r.kind, r.route, r.status, r.durationMs, r.userId, r.data);
          saved.push({ id: Number(info.lastInsertRowid), ...rowOut(r), issueId: null });
        }
        accepted++;
      }
    });
    return { accepted, rejected, events, touched: [...touched], saved };
  }

  function rowOut(r) {
    return { ts: r.ts, level: r.level, service: r.service, env: r.env, message: r.message, requestId: r.requestId, kind: r.kind, route: r.route, status: r.status, durationMs: r.durationMs, data: r.parsed };
  }

  function logRow(row) {
    let data = {};
    try { data = row.data ? JSON.parse(row.data) : {}; } catch { /* keep empty */ }
    return { id: row.id, ts: row.ts, time: new Date(row.ts).toISOString(), level: row.level, service: row.service, env: row.env, message: row.message, requestId: row.request_id, issueId: row.issue_id, kind: row.kind, route: row.route, status: row.status, durationMs: row.duration_ms, data };
  }

  function issueRow(row, now = Date.now()) {
    if (!row) return null;
    let sample = null;
    try { sample = row.sample ? JSON.parse(row.sample) : null; } catch { /* ignore */ }
    let insight = null;
    try { insight = row.insight ? JSON.parse(row.insight) : null; } catch { /* ignore */ }
    return {
      id: row.id, fingerprint: row.fingerprint, service: row.service, env: row.env, type: row.type, title: row.title, culprit: row.culprit,
      level: row.level, status: row.status, count: row.count, users: q.usersCount.get(row.id).n,
      last24h: q.countSince.get(row.id, now - 86_400_000).n,
      firstSeen: new Date(row.first_seen).toISOString(), lastSeen: new Date(row.last_seen).toISOString(),
      resolvedAt: row.resolved_at ? new Date(row.resolved_at).toISOString() : null, regressions: row.regressions,
      sample, insight, insightSource: row.insight_source,
    };
  }

  /** Logs newest first. level = minimum severity ("warn" -> warn + error). */
  function queryLogs({ level, service, env, q: text, requestId, issueId, kind, since, until, beforeId, limit = 100 } = {}) {
    const where = [];
    const args = [];
    if (level && LEVELS[level] !== undefined) { where.push('lvl <= ?'); args.push(LEVELS[level]); }
    if (service) { where.push('service = ?'); args.push(service); }
    if (env) { where.push('env = ?'); args.push(env); }
    if (requestId) { where.push('request_id = ?'); args.push(requestId); }
    if (issueId) { where.push('issue_id = ?'); args.push(Number(issueId)); }
    if (kind) { where.push('kind = ?'); args.push(kind); }
    if (since) { where.push('ts >= ?'); args.push(Number(since)); }
    if (until) { where.push('ts <= ?'); args.push(Number(until)); }
    if (beforeId) { where.push('id < ?'); args.push(Number(beforeId)); }
    if (text) { where.push('(message LIKE ? OR data LIKE ?)'); args.push(`%${text}%`, `%${text}%`); }
    const sql = `SELECT * FROM logs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
    args.push(Math.min(1_000, Math.max(1, Number(limit) || 100)));
    return db.prepare(sql).all(...args).map(logRow);
  }

  function listIssues({ status = 'open', service, env, q: text, sort = 'last_seen', limit = 100, now = Date.now() } = {}) {
    const where = [];
    const args = [];
    if (status && status !== 'all') { where.push('status = ?'); args.push(status); }
    if (service) { where.push('service = ?'); args.push(service); }
    if (env) { where.push('env = ?'); args.push(env); }
    if (text) { where.push('(title LIKE ? OR culprit LIKE ?)'); args.push(`%${text}%`, `%${text}%`); }
    const order = { count: 'count DESC', first_seen: 'first_seen DESC', last_seen: 'last_seen DESC' }[sort] || 'last_seen DESC';
    const sql = `SELECT * FROM issues ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order} LIMIT ?`;
    args.push(Math.min(500, Number(limit) || 100));
    return db.prepare(sql).all(...args).map((r) => issueRow(r, now));
  }

  function getIssue(id, { now = Date.now(), events = 20 } = {}) {
    const issue = issueRow(q.issueById.get(Number(id)), now);
    if (!issue) return null;
    issue.recent = queryLogs({ issueId: issue.id, limit: events });
    const since = now - 24 * 3_600_000;
    const rows = db.prepare('SELECT ts FROM logs WHERE issue_id = ? AND ts >= ?').all(issue.id, since);
    const hourly = new Array(24).fill(0);
    for (const r of rows) hourly[Math.min(23, Math.floor((r.ts - since) / 3_600_000))]++;
    issue.hourly = hourly;
    return issue;
  }

  function setIssueStatus(id, status, now = Date.now()) {
    if (!['open', 'resolved', 'ignored'].includes(status)) throw new Error('status must be open, resolved or ignored');
    const r = q.setStatus.run(status, status === 'resolved' ? now : null, Number(id));
    return r.changes > 0 ? issueRow(q.issueById.get(Number(id)), now) : null;
  }

  function percentile(sorted, p) {
    if (!sorted.length) return null;
    return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
  }

  /** Numbers for the overview page and the digest. */
  function stats({ hours = 24, now = Date.now(), service } = {}) {
    const since = now - hours * 3_600_000;
    const svc = service ? ' AND service = ?' : '';
    const a = service ? [since, service] : [since];
    const byLevel = Object.fromEntries(db.prepare(`SELECT level, COUNT(*) n FROM logs WHERE ts >= ?${svc} GROUP BY level`).all(...a).map((r) => [r.level, r.n]));
    const bucketMs = hours <= 48 ? 3_600_000 : 86_400_000;
    const nb = Math.ceil((hours * 3_600_000) / bucketMs);
    const buckets = Array.from({ length: nb }, (_, i) => ({ start: new Date(since + i * bucketMs).toISOString(), error: 0, warn: 0, other: 0 }));
    for (const r of db.prepare(`SELECT ts, lvl FROM logs WHERE ts >= ?${svc}`).all(...a)) {
      const b = buckets[Math.min(nb - 1, Math.floor((r.ts - since) / bucketMs))];
      if (r.lvl === 0) b.error++; else if (r.lvl === 1) b.warn++; else b.other++;
    }
    const services = db.prepare(`SELECT service, COUNT(*) total, SUM(lvl = 0) errors, SUM(lvl = 1) warnings, MAX(ts) last FROM logs WHERE ts >= ? GROUP BY service ORDER BY errors DESC, total DESC`).all(since)
      .map((r) => ({ service: r.service, total: r.total, errors: r.errors, warnings: r.warnings, lastSeen: new Date(r.last).toISOString() }));
    const httpRows = db.prepare(`SELECT route, status, duration_ms, service FROM logs WHERE kind = 'http' AND ts >= ?${svc} LIMIT 200000`).all(...a);
    const routes = new Map();
    for (const r of httpRows) {
      const key = `${r.service} ${r.route || '?'}`;
      let x = routes.get(key);
      if (!x) routes.set(key, (x = { service: r.service, route: r.route || '?', requests: 0, errors5xx: 0, durations: [] }));
      x.requests++;
      if (r.status >= 500) x.errors5xx++;
      if (r.duration_ms !== null) x.durations.push(r.duration_ms);
    }
    const routeStats = [...routes.values()].map((x) => {
      const d = x.durations.sort((m, n) => m - n);
      return { service: x.service, route: x.route, requests: x.requests, errors5xx: x.errors5xx, errorRate: x.requests ? +(x.errors5xx / x.requests * 100).toFixed(2) : 0, p50: percentile(d, 50), p95: percentile(d, 95), max: d.at(-1) ?? null };
    });
    const requests = httpRows.length;
    const errors5xx = httpRows.filter((r) => r.status >= 500).length;
    const newIssues = db.prepare(`SELECT COUNT(*) n FROM issues WHERE first_seen >= ?${svc}`).get(...a).n;
    const openIssues = db.prepare(`SELECT COUNT(*) n FROM issues WHERE status = 'open'${service ? ' AND service = ?' : ''}`).get(...(service ? [service] : [])).n;
    const regressions = db.prepare(`SELECT COUNT(DISTINCT issue_id) n FROM alerts WHERE kind = 'regression' AND channel = 'event' AND ts >= ?`).get(since).n;
    return {
      hours, since: new Date(since).toISOString(), until: new Date(now).toISOString(),
      total: Object.values(byLevel).reduce((s, n) => s + n, 0), byLevel, buckets, bucketMs, services,
      http: { requests, errors5xx, errorRate: requests ? +(errors5xx / requests * 100).toFixed(2) : 0, routes: routeStats },
      issues: { open: openIssues, new: newIssues, regressions },
    };
  }

  function issuesSeenSince(since, limit = 20) {
    return db.prepare(`SELECT i.*, (SELECT COUNT(*) FROM logs l WHERE l.issue_id = i.id AND l.ts >= ?) AS win FROM issues i WHERE i.last_seen >= ? AND i.status != 'ignored' ORDER BY win DESC LIMIT ?`)
      .all(since, since, limit).map((r) => ({ ...issueRow(r), inWindow: r.win }));
  }

  function prune(days, now = Date.now()) {
    const cutoff = now - days * 86_400_000;
    const logs = db.prepare('DELETE FROM logs WHERE ts < ?').run(cutoff).changes;
    const alerts = db.prepare('DELETE FROM alerts WHERE ts < ?').run(cutoff).changes;
    // resolved/ignored issues not seen for 4x retention are forgotten (they'd come back as "new")
    const issues = db.prepare("DELETE FROM issues WHERE status != 'open' AND last_seen < ?").run(now - days * 4 * 86_400_000).changes;
    db.exec('DELETE FROM issue_users WHERE issue_id NOT IN (SELECT id FROM issues)');
    return { logs, alerts, issues };
  }

  return {
    db,
    ingest,
    queryLogs,
    listIssues,
    getIssue,
    setIssueStatus,
    stats,
    issuesSeenSince,
    prune,
    services: () => db.prepare('SELECT DISTINCT service FROM logs ORDER BY service').all().map((r) => r.service),
    issueRaw: (id) => q.issueById.get(Number(id)),
    eventsSince: (issueId, since) => q.countSince.get(issueId, since).n,
    saveInsight: (id, insight, source, now = Date.now()) => q.saveInsight.run(JSON.stringify(insight), source, now, Number(id)),
    recordAlert: (a, now = Date.now()) => q.addAlert.run(now, a.kind, a.issueId ?? null, a.channel ?? null, a.ok ? 1 : 0, a.detail ? String(a.detail).slice(0, 500) : null),
    lastAlertAt: (issueId, kind) => q.lastAlert.get(issueId ?? null, kind)?.ts || 0,
    close: () => db.close(),
  };
}
