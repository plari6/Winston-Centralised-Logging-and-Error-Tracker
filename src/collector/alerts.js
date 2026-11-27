// Alerts on what matters, not on every log line:
//   new      - an error the team has never seen (first occurrence of a fingerprint)
//   regression - an issue marked resolved came back (the fix didn't work / was reverted)
//   spike    - an issue fires >= ALERT_SPIKE_COUNT times in ALERT_SPIKE_WINDOW_MIN minutes
// Each (issue, kind) has a cooldown so a crash loop sends one message, not thousands.
import { createHmac } from 'node:crypto';
import { ruleInsight } from '../insights.js';

const escHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const HEAD = {
  new: (i) => `New error in ${i.service}${i.env ? ` (${i.env})` : ''}`,
  regression: (i) => `Regression in ${i.service}: a resolved issue is back`,
  spike: (i, a) => `Error spike in ${i.service}: ${a.count} events in ${a.windowMin} min`,
  test: () => 'Test alert from logtrack',
};
const EMOJI = { new: '🆕', regression: '♻️', spike: '📈', test: '✅' };
const COLOR = { new: 0xe5484d, regression: 0xf5a524, spike: 0xd6409f, test: 0x30a46c };

export function formatAlert(alert) {
  const i = alert.issue;
  const hint = alert.hint || ruleInsight(i);
  return {
    headline: `${EMOJI[alert.kind] || '⚠️'} ${HEAD[alert.kind] ? HEAD[alert.kind](i, alert) : alert.kind}`,
    title: i.title,
    lines: [
      i.culprit ? `Where: ${i.culprit}` : null,
      `Seen: ${i.count}x${i.users ? `, ${i.users} user(s) affected` : ''} | first ${i.firstSeen?.slice(0, 16).replace('T', ' ')} UTC`,
      `Severity: ${hint.severity} | Likely cause: ${hint.likelyCause}`,
    ].filter(Boolean),
    url: alert.url || null,
  };
}

async function post(fetchImpl, url, body, headers = {}, timeoutMs = 8_000) {
  const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text().catch(() => '');
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 200)}`);
  return text;
}

export function createChannels(cfg, { fetchImpl = fetch } = {}) {
  const ch = [];
  if (cfg.slackWebhookUrl) ch.push({
    name: 'slack',
    send: (f) => post(fetchImpl, cfg.slackWebhookUrl, JSON.stringify({
      text: `${f.headline}: ${f.title}`,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: `*${f.headline}*\n\`${f.title.replace(/`/g, "'")}\`` } },
        { type: 'context', elements: [{ type: 'mrkdwn', text: f.lines.join('\n') }] },
        ...(f.url ? [{ type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Open issue' }, url: f.url }] }] : []),
      ],
    })),
    text: (title, body) => post(fetchImpl, cfg.slackWebhookUrl, JSON.stringify({ text: `*${title}*\n${body}` })),
  });
  if (cfg.discordWebhookUrl) ch.push({
    name: 'discord',
    send: (f, kind) => post(fetchImpl, cfg.discordWebhookUrl, JSON.stringify({
      embeds: [{ title: f.headline.slice(0, 256), description: `**${f.title.slice(0, 1500)}**\n${f.lines.join('\n')}`.slice(0, 4000), color: COLOR[kind] || 0x888888, url: f.url || undefined }],
    })),
    text: (title, body) => post(fetchImpl, cfg.discordWebhookUrl, JSON.stringify({ content: `**${title}**\n${body}`.slice(0, 2000) })),
  });
  if (cfg.teamsWebhookUrl) ch.push({
    name: 'teams',
    send: (f) => post(fetchImpl, cfg.teamsWebhookUrl, JSON.stringify({ text: `**${f.headline}**<br>${f.title}<br>${f.lines.join('<br>')}${f.url ? `<br>[Open issue](${f.url})` : ''}` })),
    text: (title, body) => post(fetchImpl, cfg.teamsWebhookUrl, JSON.stringify({ text: `**${title}**<br>${body.replace(/\n/g, '<br>')}` })),
  });
  if (cfg.telegramBotToken && cfg.telegramChatId) {
    const tg = (html) => Promise.all(String(cfg.telegramChatId).split(',').map((id) => id.trim()).filter(Boolean).map((chat) =>
      post(fetchImpl, `${cfg.telegramApiBase || 'https://api.telegram.org'}/bot${cfg.telegramBotToken}/sendMessage`, JSON.stringify({ chat_id: chat, text: html.slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true }))));
    ch.push({
      name: 'telegram',
      send: (f) => tg(`<b>${escHtml(f.headline)}</b>\n<code>${escHtml(f.title)}</code>\n${f.lines.map(escHtml).join('\n')}${f.url ? `\n<a href="${escHtml(f.url)}">Open issue</a>` : ''}`),
      text: (title, body) => tg(`<b>${escHtml(title)}</b>\n${escHtml(body)}`),
    });
  }
  if (cfg.webhookUrl) {
    const signed = (payload) => {
      const body = JSON.stringify(payload);
      const ts = Math.floor(Date.now() / 1000).toString();
      const headers = { 'x-logtrack-timestamp': ts };
      if (cfg.webhookSecret) headers['x-logtrack-signature'] = `sha256=${createHmac('sha256', cfg.webhookSecret).update(`${ts}.${body}`).digest('hex')}`;
      return post(fetchImpl, cfg.webhookUrl, body, headers);
    };
    ch.push({
      name: 'webhook',
      send: (f, kind, alert) => signed({ type: 'logtrack.alert', kind, headline: f.headline, url: f.url, issue: { ...alert.issue, sample: undefined, recent: undefined }, count: alert.count, sentAt: new Date().toISOString() }),
      text: (title, body) => signed({ type: 'logtrack.message', title, body, sentAt: new Date().toISOString() }),
    });
  }
  return ch;
}

/**
 * @param {object} cfg  settings.alerts
 * @param {{store, publicUrl?, fetchImpl?, now?, log?}} deps
 */
export function createAlerter(cfg, { store, publicUrl = '', fetchImpl = fetch, now = () => Date.now(), log = () => {} } = {}) {
  const channels = createChannels(cfg, { fetchImpl });
  const cooldownMs = (cfg.cooldownMin ?? 30) * 60_000;
  const issueUrl = (id) => (publicUrl ? `${publicUrl}/#/issues/${id}` : null);
  const envAllowed = (issue) => !cfg.environments?.length || cfg.environments.includes(issue.env || '');

  async function deliver(alert) {
    const f = formatAlert(alert);
    const results = await Promise.all(channels.map(async (c) => {
      try {
        await c.send(f, alert.kind, alert);
        store?.recordAlert({ kind: alert.kind, issueId: alert.issue.id, channel: c.name, ok: true }, now());
        return { channel: c.name, ok: true };
      } catch (err) {
        store?.recordAlert({ kind: alert.kind, issueId: alert.issue.id, channel: c.name, ok: false, detail: err.message }, now());
        log('warn', `alert via ${c.name} failed: ${err.message}`);
        return { channel: c.name, ok: false, error: err.message };
      }
    }));
    return results;
  }

  function coolingDown(issueId, kind) {
    return store ? now() - store.lastAlertAt(issueId, kind) < cooldownMs : false;
  }

  /** Called after each ingest with its events and the issues it touched. Never throws. */
  async function process({ events = [], touched = [] }) {
    if (!channels.length || !store) return [];
    const sent = [];
    const handled = new Set();
    for (const e of events) {
      if ((e.kind === 'new' && !cfg.onNew) || (e.kind === 'regression' && !cfg.onRegression)) continue;
      const issue = store.getIssue(e.issueId, { now: now(), events: 0 });
      if (!issue || issue.status === 'ignored' || !envAllowed(issue) || coolingDown(issue.id, e.kind)) continue;
      handled.add(issue.id);
      sent.push({ kind: e.kind, issueId: issue.id, results: await deliver({ kind: e.kind, issue, url: issueUrl(issue.id) }) });
    }
    if (cfg.spikeCount > 0) {
      const windowMs = (cfg.spikeWindowMin ?? 5) * 60_000;
      for (const id of touched) {
        if (handled.has(id)) continue;
        const count = store.eventsSince(id, now() - windowMs);
        if (count < cfg.spikeCount || coolingDown(id, 'spike')) continue;
        const issue = store.getIssue(id, { now: now(), events: 0 });
        if (!issue || issue.status === 'ignored' || !envAllowed(issue)) continue;
        sent.push({ kind: 'spike', issueId: id, results: await deliver({ kind: 'spike', issue, count, windowMin: cfg.spikeWindowMin, url: issueUrl(id) }) });
      }
    }
    return sent;
  }

  async function sendText(title, body) {
    return Promise.all(channels.map((c) => c.text(title, body).then(() => ({ channel: c.name, ok: true }), (err) => ({ channel: c.name, ok: false, error: err.message }))));
  }

  async function test() {
    const issue = { id: 0, service: 'logtrack', env: 'test', title: 'This is a test alert - your channel is connected', culprit: null, count: 1, users: 0, firstSeen: new Date(now()).toISOString(), sample: {} };
    const f = formatAlert({ kind: 'test', issue, hint: { severity: 'low', likelyCause: 'n/a (test)' } });
    return Promise.all(channels.map((c) => c.send(f, 'test', { issue }).then(() => ({ channel: c.name, ok: true }), (err) => ({ channel: c.name, ok: false, error: err.message }))));
  }

  return { channels: channels.map((c) => c.name), process, sendText, test, deliver };
}
