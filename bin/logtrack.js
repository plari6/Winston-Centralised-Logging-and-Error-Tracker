#!/usr/bin/env node
// logtrack - centralized logging & error tracking CLI (Winston + Express + Logtail/Sentry/self-hosted).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, Option } from 'commander';
import { loadDotEnv, collectorSettingsFromEnv, loggerOptionsFromEnv, LEVELS } from '../src/config.js';
import { openStore } from '../src/collector/store.js';
import { createCollector } from '../src/collector/server.js';
import { createAlerter } from '../src/collector/alerts.js';
import { buildDigest, summarize, digestMarkdown, digestHtml } from '../src/collector/report.js';
import { explainIssue } from '../src/insights.js';
import { createAi } from '../src/ai-setup.js';
import { createLogger } from '../src/logger.js';
import { parseDsn } from '../src/transports/sentry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
loadDotEnv();
const env = process.env;
const tty = process.stdout.isTTY && !env.NO_COLOR;
const c = (code, s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const red = (s) => c(31, s), green = (s) => c(32, s), yellow = (s) => c(33, s), dim = (s) => c(90, s), bold = (s) => c(1, s);
const log = (level, msg) => console.error(`${dim(new Date().toISOString().slice(11, 19))} ${level === 'error' ? red(level) : level === 'warn' ? yellow(level) : dim(level)} ${msg}`);
const die = (msg) => { console.error(red(`✖ ${msg}`)); process.exit(1); };
const ago = (iso) => { const s = (Date.now() - Date.parse(iso)) / 1000; return s < 60 ? `${Math.round(s)}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`; };
const trunc = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

/** Local DB or remote collector, same methods. */
function source(opts) {
  const url = opts.url || env.LOGTRACK_URL;
  if (url) {
    const base = url.replace(/\/+$/, '');
    const pass = opts.password || env.DASHBOARD_PASSWORD;
    const headers = { 'content-type': 'application/json' };
    if (pass) headers.authorization = `Basic ${Buffer.from(`${env.DASHBOARD_USER || 'admin'}:${pass}`).toString('base64')}`;
    const call = async (p, init = {}) => {
      const r = await fetch(`${base}/api${p}`, { ...init, headers, signal: AbortSignal.timeout(30_000) });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
      return body;
    };
    const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== '')).toString();
    return {
      listIssues: (q) => call(`/issues?${qs(q)}`),
      getIssue: (id) => call(`/issues/${id}`),
      setStatus: (id, status) => call(`/issues/${id}/status`, { method: 'POST', body: JSON.stringify({ status }) }),
      explain: (id, { force }) => call(`/issues/${id}/explain`, { method: 'POST', body: JSON.stringify({ force }) }),
      digest: async ({ hours, service, ai }) => { const d = await call(`/digest?${qs({ hours, service, ai: ai ? undefined : '0' })}`); return { digest: d, summary: d.summary }; },
      close: () => {},
    };
  }
  const store = openStore(opts.db || env.DB_FILE || 'data/logtrack.db');
  return {
    listIssues: async (q) => store.listIssues(q),
    getIssue: async (id) => store.getIssue(id),
    setStatus: async (id, status) => store.setIssueStatus(id, status),
    explain: async (id, { force, ai }) => {
      const issue = store.getIssue(id, { events: 0 });
      if (!issue) return null;
      if (issue.insight && !force) return { insight: issue.insight, source: issue.insightSource, cached: true };
      const r = await explainIssue(issue, { ai, onError: (e) => log('warn', `AI failed, using rules: ${e.message}`) });
      store.saveInsight(id, r.insight, r.source);
      return r;
    },
    digest: async ({ hours, service, ai }) => { const d = buildDigest(store, { hours, service }); return { digest: d, summary: await summarize(d, { ai }) }; },
    close: () => store.close(),
  };
}

const program = new Command();
program.name('logtrack').description('Centralized logging & error tracking for Node.js / Express (Winston, Logtail, Sentry, self-hosted dashboard)').version('1.0.0');
const srcOpts = (cmd) => cmd
  .option('--db <file>', 'local collector database (default DB_FILE or data/logtrack.db)')
  .option('--url <url>', 'remote collector URL instead of a local DB (env LOGTRACK_URL)')
  .option('--password <pw>', 'dashboard password for --url (env DASHBOARD_PASSWORD)');

program.command('init')
  .description('create .env from .env.example and print the 6-line integration snippet')
  .option('--force', 'overwrite an existing .env')
  .action((o) => {
    const target = path.resolve('.env');
    if (fs.existsSync(target) && !o.force) console.log(yellow('.env already exists (use --force to overwrite)'));
    else { fs.copyFileSync(path.join(ROOT, '.env.example'), target); console.log(green(`✔ wrote ${target}`)); }
    console.log(`\nAdd to your Express app:\n${dim(fs.readFileSync(path.join(ROOT, 'examples', 'express-app.js'), 'utf8').split('\n').slice(0, 30).join('\n'))}\n`);
    console.log(`Next: ${bold('logtrack doctor --send-test')} then ${bold('logtrack serve')} (self-hosted dashboard) or set LOGTAIL_SOURCE_TOKEN / SENTRY_DSN.`);
  });

program.command('serve')
  .description('run the collector + dashboard (POST /api/ingest, UI on /)')
  .option('-p, --port <n>', 'port (env PORT, default 4600)')
  .option('--db <file>', 'database file (env DB_FILE)')
  .option('--host <host>', 'bind address (env HOST, default 0.0.0.0)')
  .action(async (o) => {
    const settings = collectorSettingsFromEnv({ ...env, ...(o.port ? { PORT: o.port } : {}), ...(o.db ? { DB_FILE: o.db } : {}), ...(o.host ? { HOST: o.host } : {}) });
    const ai = createAi(env, { log });
    const collector = createCollector(settings, { ai, log });
    collector.startMaintenance();
    const server = await collector.listen().catch((err) => die(`cannot listen on ${settings.host}:${settings.port}: ${err.message}`));
    const local = ['127.0.0.1', 'localhost', '::1'].includes(settings.host);
    console.log(`${green('✔')} logtrack collector on ${bold(`http://${local ? settings.host : 'localhost'}:${server.address().port}`)}  db=${settings.dbFile}`);
    console.log(dim(`  ingest: POST /api/ingest  ${settings.ingestTokens.length ? `(${settings.ingestTokens.length} token(s))` : 'OPEN - no INGEST_TOKENS'}`));
    console.log(dim(`  dashboard auth: ${settings.dashboardPassword ? `basic (${settings.dashboardUser})` : 'NONE'}  alerts: ${collector.alerter.channels.join(', ') || 'none'}  AI: ${ai ? 'on' : 'rules only'}  retention: ${settings.retentionDays}d`));
    if (!local && (!settings.ingestTokens.length || !settings.dashboardPassword)) log('warn', 'exposed on all interfaces without INGEST_TOKENS and/or DASHBOARD_PASSWORD - set both before deploying');
    const stop = () => { server.close(); collector.close(); process.exit(0); };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
  });

program.command('demo')
  .description('offline demo: collector + dashboard + 2 instrumented services producing real errors and alerts')
  .option('-p, --port <n>', 'dashboard port', '4600')
  .option('--db <file>', 'demo database (recreated)', 'data/demo.db')
  .option('-n, --requests <n>', 'requests to simulate', '120')
  .option('--once', 'exit after the run and write a digest (CI / screenshots)')
  .option('--out <dir>', 'digest output folder for --once', 'reports')
  .action(async (o) => {
    for (const f of [o.db, `${o.db}-wal`, `${o.db}-shm`]) fs.rmSync(f, { force: true });
    const { runDemo } = await import('../src/demo.js');
    console.log(dim('running demo traffic...'));
    const d = await runDemo({ port: Number(o.port), dbFile: o.db, requests: Number(o.requests), log: (m) => log('info', m) });
    console.log(`\n${bold('HTTP results')}: ${Object.entries(d.statuses).map(([s, n]) => `${s}×${n}`).join('  ')}`);
    console.log(`${bold('Issues grouped')}: ${d.issues.length} (from ${d.issues.reduce((s, i) => s + i.count, 0)} error events)`);
    for (const i of d.issues) console.log(`  #${String(i.id).padEnd(3)} ${String(i.count).padStart(4)}x ${String(i.users).padStart(3)} users  ${trunc(i.title, 80)}  ${dim(i.culprit || '')}`);
    console.log(`${bold('Alerts')} ${d.realAlerts ? '(sent to your real channels)' : '(captured by a fake Slack webhook)'}: ${d.alerts.length}`);
    for (const a of d.alerts) console.log(`  ${trunc(a.body?.text || JSON.stringify(a.body), 110)}`);
    console.log(`${bold('Shipping')}: ${JSON.stringify(d.shipping.collector)}`);
    if (o.once) {
      const dg = buildDigest(d.store, { hours: 24 });
      const summary = await summarize(dg, { ai: createAi(env, { log }) });
      fs.mkdirSync(o.out, { recursive: true });
      fs.writeFileSync(path.join(o.out, 'digest.md'), digestMarkdown(dg, summary));
      fs.writeFileSync(path.join(o.out, 'digest.html'), digestHtml(dg, summary, { publicUrl: d.base }));
      console.log(`${green('✔')} digest written to ${path.join(o.out, 'digest.md')} and digest.html`);
      await d.stop();
      return;
    }
    console.log(`\n${green('✔')} Dashboard: ${bold(d.base)}   (Ctrl+C to stop)`);
  });

srcOpts(program.command('issues').description('list error groups'))
  .option('-s, --status <status>', 'open | resolved | ignored | all', 'open')
  .option('--service <name>').option('--sort <field>', 'last_seen | count | first_seen', 'last_seen')
  .option('-q, --query <text>', 'search title / culprit').option('-l, --limit <n>', 'max rows', '30').option('--json')
  .action(async (o) => {
    const src = source(o);
    const list = await src.listIssues({ status: o.status, service: o.service, sort: o.sort, q: o.query, limit: o.limit });
    src.close();
    if (o.json) return console.log(JSON.stringify(list, null, 2));
    if (!list.length) return console.log(green('No issues.'));
    console.log(dim(`${'ID'.padEnd(5)}${'EVENTS'.padStart(7)}${'USERS'.padStart(7)}  ${'LAST'.padEnd(5)}${'STATUS'.padEnd(10)}${'SERVICE'.padEnd(16)}ISSUE`));
    for (const i of list) {
      const st = i.status === 'open' ? red(i.status.padEnd(10)) : i.status === 'resolved' ? green(i.status.padEnd(10)) : dim(i.status.padEnd(10));
      console.log(`${String(i.id).padEnd(5)}${String(i.count).padStart(7)}${String(i.users).padStart(7)}  ${ago(i.lastSeen).padEnd(5)}${st}${trunc(i.service, 15).padEnd(16)}${trunc(i.title, 90)}`);
      if (i.culprit) console.log(`${' '.repeat(50)}${dim(i.culprit)}`);
    }
  });

srcOpts(program.command('issue <id>').description('show one issue: stack, context, recent events, diagnosis')).option('--json')
  .action(async (id, o) => {
    const src = source(o);
    const i = await src.getIssue(id).catch((e) => die(e.message));
    src.close();
    if (!i) die(`issue ${id} not found`);
    if (o.json) return console.log(JSON.stringify(i, null, 2));
    console.log(`${bold(`#${i.id} ${i.title}`)}\n${dim(i.culprit || '')}`);
    console.log(`status ${i.status} | ${i.service}${i.env ? `/${i.env}` : ''} | ${i.count} events | ${i.users} users | first ${i.firstSeen} | last ${i.lastSeen}${i.regressions ? ` | reopened ${i.regressions}x` : ''}`);
    if (i.sample?.error?.stack) console.log(`\n${red(i.sample.error.stack.split('\n').slice(0, 12).join('\n'))}`);
    if (i.insight) console.log(`\n${bold('Diagnosis')} (${i.insightSource}) [${i.insight.severity}]\n  cause: ${i.insight.likelyCause}\n  fix:   ${i.insight.suggestedFix}`);
    const ctx = { ...(i.sample || {}) }; delete ctx.error;
    console.log(`\n${bold('Latest context')}\n${dim(JSON.stringify(ctx, null, 2))}`);
    console.log(`\n${bold('Recent events')}`);
    for (const l of i.recent || []) console.log(`  ${l.time}  ${l.requestId ? dim(`req=${l.requestId.slice(0, 8)} `) : ''}${trunc(l.message, 100)}`);
  });

for (const [name, status, desc] of [['resolve', 'resolved', 'mark an issue resolved (alerts again if it comes back)'], ['ignore', 'ignored', 'ignore an issue (no alerts)'], ['reopen', 'open', 'reopen an issue']]) {
  srcOpts(program.command(`${name} <ids...>`).description(desc)).action(async (ids, o) => {
    const src = source(o);
    for (const id of ids) {
      const r = await src.setStatus(id, status).catch((e) => ({ error: e.message }));
      console.log(r && !r.error ? `${green('✔')} #${id} -> ${status}` : red(`✖ #${id}: ${r?.error || 'not found'}`));
    }
    src.close();
  });
}

srcOpts(program.command('explain <id>').description('diagnose an issue: likely cause + fix (AI via fallback chain, rules if unavailable)'))
  .option('--force', 'ignore the cached diagnosis').option('--no-ai', 'rules only').option('--json')
  .action(async (id, o) => {
    const src = source(o);
    const ai = o.ai ? createAi(env, { log }) : null;
    const r = await src.explain(id, { force: o.force || !o.ai, ai }).catch((e) => die(e.message));
    src.close();
    if (!r) die(`issue ${id} not found`);
    if (o.json) return console.log(JSON.stringify(r, null, 2));
    const x = r.insight;
    console.log(`${bold('Severity')}  ${x.severity}\n${bold('What')}      ${x.summary}\n${bold('Cause')}     ${x.likelyCause}\n${bold('Fix')}       ${x.suggestedFix}\n${bold('Impact')}    ${x.customerImpact || '-'}\n${dim(`source: ${r.source}${r.cached ? ' (cached)' : ''}`)}`);
  });

srcOpts(program.command('digest').description('error digest for the last N hours (Markdown / HTML / JSON), optionally sent to alert channels'))
  .option('--hours <n>', 'window', '24').option('--service <name>')
  .option('-f, --format <list>', 'md,html,json', 'md').option('-o, --out <dir>', 'write files here instead of stdout')
  .option('--send', 'post the summary to the configured alert channels').option('--no-ai', 'rules-only summary')
  .action(async (o) => {
    const src = source(o);
    const ai = o.ai ? createAi(env, { log }) : null;
    const { digest, summary } = await src.digest({ hours: Number(o.hours), service: o.service, ai }).catch((e) => die(e.message));
    src.close();
    const formats = o.format.split(',').map((s) => s.trim());
    const publicUrl = env.PUBLIC_URL || '';
    const out = { md: () => digestMarkdown(digest, summary), html: () => digestHtml(digest, summary, { publicUrl }), json: () => JSON.stringify({ ...digest, summary }, null, 2) };
    if (o.out) {
      fs.mkdirSync(o.out, { recursive: true });
      const stamp = new Date().toISOString().slice(0, 10);
      for (const f of formats) { if (!out[f]) continue; const file = path.join(o.out, `digest-${stamp}.${f}`); fs.writeFileSync(file, out[f]()); console.log(`${green('✔')} ${file}`); }
    } else {
      for (const f of formats) if (out[f]) console.log(out[f]());
    }
    if (o.send) {
      const alerter = createAlerter(collectorSettingsFromEnv(env).alerts, {});
      if (!alerter.channels.length) die('no alert channel configured (SLACK_WEBHOOK_URL, DISCORD_WEBHOOK_URL, TELEGRAM_*, TEAMS_WEBHOOK_URL, ALERT_WEBHOOK_URL)');
      const top = digest.topIssues.slice(0, 5).map((i) => `• ${trunc(i.title, 90)} - ${i.inWindow}x, ${i.users} users`).join('\n');
      const res = await alerter.sendText(`Error digest - last ${digest.hours} h`, `${summary.text}${top ? `\n\nTop issues:\n${top}` : ''}${publicUrl ? `\n\n${publicUrl}` : ''}`);
      for (const r of res) console.log(r.ok ? `${green('✔')} sent to ${r.channel}` : red(`✖ ${r.channel}: ${r.error}`));
    }
  });

program.command('tail')
  .description('live tail logs from a collector (SSE) or pretty-print / follow a local Winston JSON log file')
  .option('--url <url>', 'collector URL (env LOGTRACK_URL, default http://localhost:PORT)')
  .option('--password <pw>').option('--file <path>', 'local JSON-lines log file instead of a collector')
  .option('-l, --level <level>', 'minimum level', 'http').option('--service <name>').option('--json', 'raw JSON lines')
  .option('--no-follow', 'with --file: print and exit')
  .action(async (o) => {
    const min = LEVELS[o.level] ?? LEVELS.http;
    const colorLv = { error: red, warn: yellow, info: green, http: (s) => c(36, s) };
    const print = (l) => {
      if ((LEVELS[l.level] ?? 2) > min || (o.service && l.service !== o.service)) return;
      if (o.json) return console.log(JSON.stringify(l));
      const t = (l.time || l.timestamp || new Date(l.ts || Date.now()).toISOString()).slice(11, 23);
      const req = l.requestId ? dim(` req=${String(l.requestId).slice(0, 8)}`) : '';
      console.log(`${dim(t)} ${(colorLv[l.level] || dim)(String(l.level).toUpperCase().padEnd(5))} ${dim(`[${l.service || '-'}]`)} ${l.message}${req}`);
      const stack = l.error?.stack || l.data?.error?.stack;
      if (stack && l.level === 'error') console.log(red(stack.split('\n').slice(0, 6).join('\n')));
    };
    if (o.file) {
      let pos = 0;
      const read = () => {
        const size = fs.statSync(o.file).size;
        if (size < pos) pos = 0; // rotated
        if (size === pos) return;
        const buf = Buffer.alloc(size - pos);
        const fd = fs.openSync(o.file, 'r'); fs.readSync(fd, buf, 0, buf.length, pos); fs.closeSync(fd);
        pos = size;
        for (const line of buf.toString('utf8').split('\n')) { if (!line.trim()) continue; try { print(JSON.parse(line)); } catch { console.log(line); } }
      };
      if (!fs.existsSync(o.file)) die(`no such file: ${o.file}`);
      read();
      if (o.follow) setInterval(read, 500);
      return;
    }
    const base = (o.url || env.LOGTRACK_URL || `http://localhost:${env.PORT || 4600}`).replace(/\/+$/, '');
    const pass = o.password || env.DASHBOARD_PASSWORD;
    const headers = pass ? { authorization: `Basic ${Buffer.from(`${env.DASHBOARD_USER || 'admin'}:${pass}`).toString('base64')}` } : {};
    const qs = new URLSearchParams({ level: o.level, ...(o.service ? { service: o.service } : {}) });
    const res = await fetch(`${base}/api/stream?${qs}`, { headers }).catch((e) => die(`cannot reach ${base}: ${e.cause?.code || e.message}`));
    if (!res.ok) die(`collector answered HTTP ${res.status}`);
    console.error(dim(`tailing ${base} (level >= ${o.level}) - Ctrl+C to stop`));
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const evt = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = evt.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('');
        if (data) for (const l of JSON.parse(data)) print({ ...l, error: l.data?.error, time: new Date(l.ts).toISOString() });
      }
    }
  });

program.command('ship <file>')
  .description('send an existing Winston/JSON-lines log file to the configured destinations (backfill, migration)')
  .addOption(new Option('--to <dest>', 'destination').choices(['collector', 'logtail', 'sentry', 'all']).default('all'))
  .option('--dry-run', 'count records only')
  .action(async (file, o) => {
    if (!fs.existsSync(file)) die(`no such file: ${file}`);
    const opts = loggerOptionsFromEnv(env);
    const dests = { collector: opts.collector, logtail: opts.logtail, sentry: opts.sentry };
    const chosen = Object.entries(dests).filter(([k, v]) => v && (o.to === 'all' || o.to === k));
    if (!chosen.length) die(`no destination configured for --to ${o.to} (set COLLECTOR_URL, LOGTAIL_SOURCE_TOKEN or SENTRY_DSN)`);
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
    const recs = [];
    let bad = 0;
    for (const l of lines) { try { recs.push(JSON.parse(l)); } catch { bad++; } }
    console.log(`${recs.length} record(s), ${bad} unparseable line(s) -> ${chosen.map(([k]) => k).join(', ')}`);
    if (o.dryRun) return;
    const { CollectorTransport } = await import('../src/transports/collector.js');
    const { LogtailTransport } = await import('../src/transports/logtail.js');
    const { SentryTransport } = await import('../src/transports/sentry.js');
    const Cls = { collector: CollectorTransport, logtail: LogtailTransport, sentry: SentryTransport };
    for (const [k, cfg] of chosen) {
      const t = new Cls[k]({ ...cfg, spoolFile: null, flushIntervalMs: 60_000, maxQueue: 1e9 });
      const minLvl = LEVELS[cfg.level || 'silly'] ?? 6;
      for (const r of recs) if ((LEVELS[r.level] ?? 2) <= minLvl) t.log(r, () => {});
      await t.close();
      const s = t.stats;
      console.log(`${s.failed || s.spooled ? red('✖') : green('✔')} ${k}: sent ${s.sent}, failed ${s.failed + s.spooled}, skipped ${s.skipped}${s.lastError ? dim(` (last error: ${s.lastError})`) : ''}`);
    }
  });

program.command('doctor')
  .description('check configuration; --send-test ships a test log/error to every destination and alert channel')
  .option('--send-test', 'send test events').option('--ping-ai', 'call each configured AI model once')
  .action(async (o) => {
    const opts = loggerOptionsFromEnv(env);
    const settings = collectorSettingsFromEnv(env);
    const ok = (m) => console.log(`${green('✔')} ${m}`), warn = (m) => console.log(`${yellow('!')} ${m}`), bad = (m) => console.log(`${red('✖')} ${m}`);
    let problems = 0;
    console.log(bold('Logger'));
    ok(`service=${opts.service} env=${opts.env} level=${opts.level} format=${opts.format}${opts.release ? ` release=${opts.release}` : ''}`);
    opts.file ? ok(`file logs: ${opts.file.dir} (${opts.file.maxSizeMB} MB x ${opts.file.maxFiles})`) : warn('file logs off (LOG_DIR empty) - fine on Docker/PaaS');
    opts.logtail ? ok(`Logtail: token set, endpoint ${opts.logtail.endpoint || 'https://in.logs.betterstack.com'}, level >= ${opts.logtail.level}`) : warn('Logtail off (LOGTAIL_SOURCE_TOKEN empty)');
    if (opts.sentry) { try { const d = parseDsn(opts.sentry.dsn); ok(`Sentry: project ${d.projectId} @ ${d.host}, max ${opts.sentry.maxPerMinute}/min, dedupe ${opts.sentry.dedupeMs / 1000}s`); } catch (e) { bad(e.message); problems++; } }
    else warn('Sentry off (SENTRY_DSN empty)');
    opts.collector ? ok(`collector: ${opts.collector.url}${opts.collector.token ? ' (token set)' : ' (no token)'}`) : warn('collector shipping off (COLLECTOR_URL empty)');
    if (opts.collector) {
      try { const r = await fetch(`${opts.collector.url.replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(5_000) }); r.ok ? ok('collector /health reachable') : (bad(`collector /health HTTP ${r.status}`), problems++); }
      catch (e) { bad(`collector unreachable: ${e.cause?.code || e.message}`); problems++; }
    }
    console.log(bold('\nCollector server'));
    ok(`port ${settings.port}, db ${settings.dbFile}, retention ${settings.retentionDays}d`);
    settings.ingestTokens.length ? ok(`${settings.ingestTokens.length} ingest token(s)`) : warn('INGEST_TOKENS empty - anyone who can reach /api/ingest can write logs');
    settings.dashboardPassword ? ok('dashboard password set') : warn('DASHBOARD_PASSWORD empty - dashboard is public');
    const alerter = createAlerter(settings.alerts, {});
    alerter.channels.length ? ok(`alert channels: ${alerter.channels.join(', ')}`) : warn('no alert channel configured');
    console.log(bold('\nAI (diagnosis & digest summary)'));
    const ai = createAi(env, { log });
    if (!ai) warn('no AI key - rules-based diagnosis only (set GEMINI_API_KEY / GROQ_API_KEY / ...)');
    else {
      const st = ai.status();
      ok(`${st.filter((t) => t.state !== 'disabled').length}/${st.length} models enabled`);
      if (o.pingAi) for (const t of st.filter((x) => x.state !== 'disabled')) {
        const t0 = Date.now();
        try { await ai.generate({ only: t.id, messages: [{ role: 'user', content: 'Reply with OK' }], maxTokens: 1024, timeoutMs: 15_000 }); ok(`${t.id} ${Date.now() - t0} ms`); }
        catch (e) { bad(`${t.id}: ${e.kind || ''} ${e.message.slice(0, 120)}`); }
      }
    }
    if (o.sendTest) {
      console.log(bold('\nTest events'));
      const logger = createLogger({ ...opts, console: false, file: false, retryBaseMs: 200 });
      const err = new Error('logtrack doctor test error - safe to resolve');
      logger.info('logtrack doctor test log', { kind: 'doctor' });
      logger.error('logtrack doctor test', { err, fingerprint: ['logtrack-doctor-test'] });
      await logger.flush(15_000);
      for (const [name, s] of Object.entries(logger.shippingStats())) {
        s.sent && !s.failed && !s.spooled ? ok(`${name}: delivered ${s.sent}`) : (bad(`${name}: sent ${s.sent}, failed ${s.failed + s.spooled} - ${s.lastError}`), problems++);
      }
      if (!Object.keys(logger.shippingStats()).length) warn('no HTTP destination configured to test');
      if (alerter.channels.length) for (const r of await alerter.test()) r.ok ? ok(`alert ${r.channel}: delivered`) : (bad(`alert ${r.channel}: ${r.error}`), problems++);
      logger.close();
    }
    console.log(problems ? red(`\n${problems} problem(s) found`) : green('\nAll checks passed'));
    process.exitCode = problems ? 1 : 0;
  });

srcOpts(program.command('prune').description('delete logs older than N days (the server also does this every 6 h)'))
  .option('-d, --days <n>', 'retention days (env RETENTION_DAYS)', env.RETENTION_DAYS || '14')
  .action((o) => {
    const store = openStore(o.db || env.DB_FILE || 'data/logtrack.db');
    const r = store.prune(Number(o.days));
    store.close();
    console.log(`${green('✔')} removed ${r.logs} log(s), ${r.alerts} alert record(s), ${r.issues} stale issue(s)`);
  });

program.parseAsync().catch((err) => die(err.message));
