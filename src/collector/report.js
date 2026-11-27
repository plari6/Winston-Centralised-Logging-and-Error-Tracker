// Daily/weekly error digest: what broke, how often, who was affected, which endpoints are slow.
// Markdown (Slack/email/GitHub), HTML (send to a client) and JSON. Optional AI executive summary.
import { ruleInsight } from '../insights.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const pct = (n) => `${Number(n || 0).toFixed(2)}%`;
const ms = (n) => (n === null || n === undefined ? '-' : `${Math.round(n)} ms`);

export function buildDigest(store, { hours = 24, now = Date.now(), service, top = 10 } = {}) {
  const stats = store.stats({ hours, now, service });
  const since = now - hours * 3_600_000;
  let issues = store.issuesSeenSince(since, 200);
  if (service) issues = issues.filter((i) => i.service === service);
  const newIssues = issues.filter((i) => Date.parse(i.firstSeen) >= since);
  const regressed = issues.filter((i) => i.regressions > 0 && i.status === 'open' && Date.parse(i.lastSeen) >= since && Date.parse(i.firstSeen) < since);
  const topIssues = issues.slice(0, top).map((i) => ({ ...i, hint: i.insight || ruleInsight(i) }));
  const slowRoutes = [...stats.http.routes].filter((r) => r.requests >= 3).sort((a, b) => (b.p95 ?? 0) - (a.p95 ?? 0)).slice(0, 5);
  const failingRoutes = [...stats.http.routes].filter((r) => r.errors5xx > 0).sort((a, b) => b.errors5xx - a.errors5xx).slice(0, 5);
  const affectedUsers = topIssues.reduce((s, i) => s + (i.users || 0), 0);
  return { generatedAt: new Date(now).toISOString(), hours, service: service || null, stats, newIssues, regressed, topIssues, slowRoutes, failingRoutes, affectedUsers };
}

/** Plain-language summary without AI (also the fallback when every model fails). */
export function ruleSummary(d) {
  const s = d.stats;
  const errors = s.byLevel.error || 0;
  if (!s.total) return `No logs received in the last ${d.hours} h. If services are running, check that they ship to the collector (COLLECTOR_URL / token).`;
  const parts = [`In the last ${d.hours} h the services sent ${s.total} log events, ${errors} of them errors`];
  if (s.http.requests) parts[0] += `, across ${s.http.requests} HTTP requests (${pct(s.http.errorRate)} failed with 5xx)`;
  parts[0] += '.';
  if (d.newIssues.length) {
    const first = [...d.newIssues].sort((a, b) => b.inWindow - a.inWindow)[0];
    parts.push(`${d.newIssues.length} new issue(s) appeared, the most frequent being "${first.title}".`);
  }
  if (d.regressed.length) parts.push(`${d.regressed.length} previously resolved issue(s) came back.`);
  const worst = d.topIssues[0];
  if (worst) parts.push(`Top priority: "${worst.title}" (${worst.inWindow} events${worst.users ? `, ${worst.users} users` : ''}) - ${worst.hint.likelyCause}`);
  if (d.slowRoutes[0]?.p95 > 1000) parts.push(`Slowest endpoint: ${d.slowRoutes[0].route} (p95 ${ms(d.slowRoutes[0].p95)}).`);
  if (!errors) parts.push('No errors - a clean period.');
  return parts.join(' ');
}

export async function summarize(digest, { ai } = {}) {
  if (ai) {
    try {
      const facts = {
        hours: digest.hours, totals: digest.stats.byLevel, http: { requests: digest.stats.http.requests, errorRate: digest.stats.http.errorRate },
        newIssues: digest.newIssues.slice(0, 5).map((i) => ({ title: i.title, events: i.inWindow, users: i.users, service: i.service })),
        regressions: digest.regressed.slice(0, 5).map((i) => i.title),
        top: digest.topIssues.slice(0, 5).map((i) => ({ title: i.title, events: i.inWindow, users: i.users, likelyCause: i.hint.likelyCause })),
        slowRoutes: digest.slowRoutes.slice(0, 3).map((r) => ({ route: r.route, p95: r.p95 })),
      };
      const r = await ai.generate({
        system: 'You write short operations summaries for a small software team and their non-technical client. Use only the given facts. 3-5 sentences, plain English, lead with the most important problem and what to do next. No markdown headings.',
        messages: [{ role: 'user', content: JSON.stringify(facts) }],
        maxTokens: 1024,
        temperature: 0.3,
        parse: (t) => { const x = String(t).trim(); if (x.length < 40) throw new Error('summary too short'); return x; },
      });
      return { text: r.data, source: `ai:${r.target}` };
    } catch { /* fall through to rules */ }
  }
  return { text: ruleSummary(digest), source: 'rules' };
}

export function digestMarkdown(d, summary) {
  const s = d.stats;
  const L = [];
  L.push(`# Error digest - last ${d.hours} h${d.service ? ` - ${d.service}` : ''}`);
  L.push(`_${d.stats.since.slice(0, 16).replace('T', ' ')} → ${d.stats.until.slice(0, 16).replace('T', ' ')} UTC_`, '');
  if (summary) L.push(`> ${summary.text}`, '');
  L.push('| Events | Errors | Warnings | Requests | 5xx rate | Open issues | New | Regressed |', '|---|---|---|---|---|---|---|---|');
  L.push(`| ${s.total} | ${s.byLevel.error || 0} | ${s.byLevel.warn || 0} | ${s.http.requests} | ${pct(s.http.errorRate)} | ${s.issues.open} | ${d.newIssues.length} | ${d.regressed.length} |`, '');
  if (d.topIssues.length) {
    L.push('## Top issues', '', '| # | Issue | Service | Events | Users | Severity | Likely cause |', '|---|---|---|---|---|---|---|');
    d.topIssues.forEach((i) => L.push(`| ${i.id} | ${i.title.replace(/\|/g, '\\|').slice(0, 90)} | ${i.service} | ${i.inWindow} | ${i.users} | ${i.hint.severity} | ${i.hint.likelyCause.replace(/\|/g, '\\|').slice(0, 120)} |`));
    L.push('');
  }
  if (d.newIssues.length) { L.push('## New issues'); d.newIssues.forEach((i) => L.push(`- **${i.title}** (${i.service}) - ${i.culprit || 'no stack'} - first seen ${i.firstSeen.slice(0, 16).replace('T', ' ')}`)); L.push(''); }
  if (d.regressed.length) { L.push('## Regressions'); d.regressed.forEach((i) => L.push(`- **${i.title}** (${i.service}) - reopened ${i.regressions}x`)); L.push(''); }
  if (d.failingRoutes.length) {
    L.push('## Failing endpoints', '', '| Service | Route | Requests | 5xx | Error rate |', '|---|---|---|---|---|');
    d.failingRoutes.forEach((r) => L.push(`| ${r.service} | ${r.route} | ${r.requests} | ${r.errors5xx} | ${pct(r.errorRate)} |`));
    L.push('');
  }
  if (d.slowRoutes.length) {
    L.push('## Slowest endpoints (p95)', '', '| Service | Route | Requests | p50 | p95 | max |', '|---|---|---|---|---|---|');
    d.slowRoutes.forEach((r) => L.push(`| ${r.service} | ${r.route} | ${r.requests} | ${ms(r.p50)} | ${ms(r.p95)} | ${ms(r.max)} |`));
    L.push('');
  }
  if (s.services.length) {
    L.push('## Services', '', '| Service | Events | Errors | Warnings | Last seen |', '|---|---|---|---|---|');
    s.services.forEach((x) => L.push(`| ${x.service} | ${x.total} | ${x.errors} | ${x.warnings} | ${x.lastSeen.slice(0, 16).replace('T', ' ')} |`));
  }
  return `${L.join('\n')}\n`;
}

export function digestHtml(d, summary, { publicUrl = '' } = {}) {
  const s = d.stats;
  const link = (id) => (publicUrl ? `${publicUrl}/#/issues/${id}` : null);
  const tile = (label, value, tone = '') => `<div class="tile ${tone}"><div class="v">${esc(value)}</div><div class="l">${esc(label)}</div></div>`;
  const sev = (x) => `<span class="sev ${esc(x)}">${esc(x)}</span>`;
  const rows = (arr, fn) => arr.map(fn).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Error digest - last ${d.hours} h</title>
<style>
:root{--bg:#f7f7f8;--card:#fff;--fg:#1c1c1f;--mut:#6b6b76;--line:#e4e4e9;--red:#d93036;--amber:#b4690e;--green:#2f8a4c}
@media(prefers-color-scheme:dark){:root{--bg:#111113;--card:#1a1a1d;--fg:#ececef;--mut:#9a9aa5;--line:#2c2c31;--red:#f2555a;--amber:#f1a10d;--green:#46a758}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:980px;margin:0 auto;padding:32px 20px}h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 10px}
.mut{color:var(--mut)}.summary{background:var(--card);border:1px solid var(--line);border-left:4px solid var(--fg);padding:14px 16px;border-radius:8px;margin:18px 0}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px}.tile{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px}
.tile .v{font-size:22px;font-weight:600;font-variant-numeric:tabular-nums}.tile .l{color:var(--mut);font-size:12px}.tile.bad .v{color:var(--red)}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:8px;overflow:hidden}
th,td{padding:8px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}th{font-size:12px;color:var(--mut);font-weight:500}
td.n{text-align:right;font-variant-numeric:tabular-nums}a{color:inherit}.sev{font-size:11px;padding:1px 6px;border-radius:4px;border:1px solid var(--line)}
.sev.critical,.sev.high{color:var(--red);border-color:currentColor}.sev.medium{color:var(--amber);border-color:currentColor}
code{font-family:ui-monospace,Consolas,monospace;font-size:12px}
</style></head><body><main>
<h1>Error digest - last ${d.hours} h${d.service ? ` · ${esc(d.service)}` : ''}</h1>
<div class="mut">${esc(s.since.slice(0, 16).replace('T', ' '))} → ${esc(s.until.slice(0, 16).replace('T', ' '))} UTC</div>
${summary ? `<div class="summary">${esc(summary.text)}</div>` : ''}
<div class="tiles">${tile('Errors', s.byLevel.error || 0, (s.byLevel.error || 0) ? 'bad' : '')}${tile('Warnings', s.byLevel.warn || 0)}${tile('HTTP requests', s.http.requests)}${tile('5xx rate', pct(s.http.errorRate), s.http.errorRate > 1 ? 'bad' : '')}${tile('New issues', d.newIssues.length, d.newIssues.length ? 'bad' : '')}${tile('Open issues', s.issues.open)}</div>
${d.topIssues.length ? `<h2>Top issues</h2><table><tr><th>Issue</th><th>Service</th><th>Events</th><th>Users</th><th>Severity</th><th>Likely cause / fix</th></tr>
${rows(d.topIssues, (i) => `<tr><td>${link(i.id) ? `<a href="${esc(link(i.id))}">` : ''}<strong>${esc(i.title)}</strong>${link(i.id) ? '</a>' : ''}<div class="mut"><code>${esc(i.culprit || '')}</code></div></td><td>${esc(i.service)}</td><td class="n">${i.inWindow}</td><td class="n">${i.users}</td><td>${sev(i.hint.severity)}</td><td>${esc(i.hint.likelyCause)}<div class="mut">${esc(i.hint.suggestedFix)}</div></td></tr>`)}</table>` : '<h2>No errors in this period</h2>'}
${d.failingRoutes.length ? `<h2>Failing endpoints</h2><table><tr><th>Service</th><th>Route</th><th>Requests</th><th>5xx</th><th>Error rate</th></tr>${rows(d.failingRoutes, (r) => `<tr><td>${esc(r.service)}</td><td><code>${esc(r.route)}</code></td><td class="n">${r.requests}</td><td class="n">${r.errors5xx}</td><td class="n">${pct(r.errorRate)}</td></tr>`)}</table>` : ''}
${d.slowRoutes.length ? `<h2>Slowest endpoints</h2><table><tr><th>Service</th><th>Route</th><th>Requests</th><th>p50</th><th>p95</th><th>max</th></tr>${rows(d.slowRoutes, (r) => `<tr><td>${esc(r.service)}</td><td><code>${esc(r.route)}</code></td><td class="n">${r.requests}</td><td class="n">${ms(r.p50)}</td><td class="n">${ms(r.p95)}</td><td class="n">${ms(r.max)}</td></tr>`)}</table>` : ''}
${s.services.length ? `<h2>Services</h2><table><tr><th>Service</th><th>Events</th><th>Errors</th><th>Warnings</th><th>Last seen (UTC)</th></tr>${rows(s.services, (x) => `<tr><td>${esc(x.service)}</td><td class="n">${x.total}</td><td class="n">${x.errors}</td><td class="n">${x.warnings}</td><td>${esc(x.lastSeen.slice(0, 16).replace('T', ' '))}</td></tr>`)}</table>` : ''}
<p class="mut" style="margin-top:28px">Generated ${esc(d.generatedAt.slice(0, 16).replace('T', ' '))} UTC by logtrack${summary ? ` · summary: ${esc(summary.source)}` : ''}</p>
</main></body></html>`;
}
