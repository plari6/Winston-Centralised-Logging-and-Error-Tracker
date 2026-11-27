// "What does this error mean and what do I do?" - AI explanation through the multi-model
// fallback router, with a rules engine that always answers (no key, quota gone, offline).
import { parseStack, shortPath } from './fingerprint.js';

const RULES = [
  { re: /ECONNREFUSED/i, cause: 'A dependency (database, cache or internal API) refused the connection: it is down, restarting, or the host/port in the config is wrong.', fix: 'Check that the service at the address in the error is running and reachable from this server; verify the host/port env vars; add a retry with backoff and a health check on that dependency.', sev: 'critical' },
  { re: /ETIMEDOUT|ESOCKETTIMEDOUT|TimeoutError|timed? ?out/i, cause: 'A call to an external service or database took too long and was aborted.', fix: 'Find which dependency timed out (see culprit), check its latency/status page, add a sensible timeout + retry, and consider a circuit breaker or cached fallback.', sev: 'high' },
  { re: /ENOTFOUND|EAI_AGAIN/i, cause: 'DNS lookup failed: the hostname in the configuration is wrong or DNS is temporarily unavailable.', fix: 'Verify the hostname in the env vars (typos, missing region), and test DNS from the server (`nslookup`).', sev: 'high' },
  { re: /ECONNRESET|socket hang up|EPIPE/i, cause: 'The remote side closed the connection mid-request (restart, load balancer idle timeout, or keep-alive mismatch).', fix: 'Retry idempotent requests, align keep-alive timeouts with the load balancer, and check the remote service logs at that time.', sev: 'medium' },
  { re: /EADDRINUSE/i, cause: 'The port is already used by another process (old instance still running).', fix: 'Stop the previous process or change PORT; make the process manager wait for graceful shutdown.', sev: 'high' },
  { re: /password authentication failed|ER_ACCESS_DENIED|Authentication failed|SASL/i, cause: 'Database credentials are wrong or were rotated.', fix: 'Update the DB user/password secret and restart; check that the user has access to this database.', sev: 'critical' },
  { re: /too many (clients|connections)|ER_CON_COUNT_ERROR|remaining connection slots/i, cause: 'The database connection limit is exhausted (pool too large, connection leak, or too many instances).', fix: 'Lower the pool size per instance, release connections in finally blocks, or put a pooler (PgBouncer) in front.', sev: 'critical' },
  { re: /E11000|duplicate key|UniqueConstraint|ER_DUP_ENTRY|SQLITE_CONSTRAINT_UNIQUE/i, cause: 'A record with the same unique value already exists (double submit, retry, or race condition).', fix: 'Make the write idempotent (upsert or check-then-insert in a transaction) and return 409 Conflict instead of 500.', sev: 'medium' },
  { re: /deadlock|ER_LOCK_WAIT_TIMEOUT|could not serialize/i, cause: 'Concurrent transactions blocked each other.', fix: 'Keep transactions short, update rows in a consistent order, and retry on deadlock errors.', sev: 'high' },
  { re: /Cannot read propert(y|ies) of (undefined|null)|is not iterable|undefined is not an object/i, cause: 'Code used a value that was missing (undefined/null) - often an unexpected API response, a missing DB row, or an optional field.', fix: 'Guard the access shown in the culprit line (optional chaining / early 404), and validate inputs and third-party responses before using them.', sev: 'medium' },
  { re: /is not a function/i, cause: 'Something expected to be a function is not - usually a wrong import, a renamed method after a dependency upgrade, or a missing mock.', fix: 'Check the import/export at the culprit line and the dependency version that changed recently.', sev: 'medium' },
  { re: /Unexpected token .* JSON|JSON\.parse|is not valid JSON/i, cause: 'Invalid JSON was parsed - often an HTML error page returned by an upstream API, or an empty body.', fix: 'Check the upstream response status/content-type before parsing and log the first bytes of the body on failure.', sev: 'medium' },
  { re: /jwt expired|TokenExpiredError|invalid signature|JsonWebTokenError/i, cause: 'An authentication token is expired or signed with a different secret.', fix: 'Return 401 (not 500) for auth failures, refresh tokens on the client, and check JWT secret consistency across instances.', sev: 'low' },
  { re: /ENOENT/i, cause: 'A file or directory the code expects does not exist on this server.', fix: 'Check the path (relative paths depend on the working directory), create it at startup, or ship the file with the build.', sev: 'medium' },
  { re: /heap out of memory|ERR_WORKER_OUT_OF_MEMORY|JavaScript heap/i, cause: 'The process ran out of memory (memory leak or loading too much data at once).', fix: 'Stream large data instead of buffering, paginate queries, take a heap snapshot, and raise --max-old-space-size only as a stop-gap.', sev: 'critical' },
  { re: /\b(?:status(?: code)?|HTTP) 429\b|rate.?limit|Too Many Requests/i, cause: 'An external API is rate limiting this service.', fix: 'Respect Retry-After, add a queue/concurrency limit, cache responses, or upgrade the API plan.', sev: 'medium' },
  { re: /\b(?:status(?: code)?|HTTP) 40[13]\b|Unauthorized|Forbidden|invalid api key/i, cause: 'An external API rejected the credentials (expired or revoked API key, wrong environment key).', fix: 'Rotate/update the API key in the secrets and confirm it belongs to the right environment (test vs live).', sev: 'high' },
  { re: /\b(?:status(?: code)?|HTTP) 50[234]\b|Bad Gateway|Service Unavailable|Gateway Timeout/i, cause: 'An upstream service is failing or overloaded.', fix: 'Check the provider status page, retry with backoff, and show users a graceful fallback.', sev: 'high' },
  { re: /ValidationError|ZodError|ValidatorError|invalid input/i, cause: 'Input failed validation but surfaced as a server error.', fix: 'Catch validation errors and return 400 with the field errors instead of 500.', sev: 'low' },
  { re: /card_declined|StripeCardError|insufficient_funds/i, cause: 'A customer payment was declined by the card issuer.', fix: 'Treat declines as a normal 402 flow with a clear message (not a server error); alert only on Stripe API/auth errors.', sev: 'low' },
];

const CRITICAL_ROUTES = /pay|checkout|order|billing|subscri|auth|login|signup|register|cart/i;
const SEVERITIES = ['low', 'medium', 'high', 'critical'];

function issueText(issue) {
  const s = issue.sample || {};
  return `${issue.title || ''} ${s.error?.message || ''} ${s.error?.code || ''} ${s.error?.type || ''} ${s.error?.cause?.type || ''} ${s.error?.cause?.message || ''}`;
}

/** Deterministic diagnosis, used when AI is off or unavailable, and in alerts (instant). */
export function ruleInsight(issue) {
  const text = issueText(issue);
  const rule = RULES.find((r) => r.re.test(text));
  const s = issue.sample || {};
  const route = s.route || s.path || '';
  let sev = rule?.sev || 'medium';
  if (s.fatal || s.kind === 'crash') sev = 'critical';
  else if (route && CRITICAL_ROUTES.test(route) && SEVERITIES.indexOf(sev) < 2) sev = 'high';
  if ((issue.users || 0) >= 50 && SEVERITIES.indexOf(sev) < 3) sev = SEVERITIES[SEVERITIES.indexOf(sev) + 1];
  const where = issue.culprit ? ` in ${issue.culprit}` : '';
  const impact = [
    issue.count ? `${issue.count} occurrence(s)` : null,
    issue.users ? `${issue.users} affected user(s)` : null,
    route ? `on ${s.method ? `${s.method} ` : ''}${route}` : null,
  ].filter(Boolean).join(', ');
  return {
    summary: `${issue.type || 'Error'}${where}: ${(s.error?.message || issue.title || '').slice(0, 160)}`,
    likelyCause: rule?.cause || 'No known pattern matched. Inspect the stack trace and the request context of the latest event.',
    suggestedFix: rule?.fix || 'Reproduce with the request shown in the latest event, add a test, and handle this failure explicitly instead of letting it bubble up as a 500.',
    severity: sev,
    customerImpact: impact || 'unknown',
    source: 'rules',
  };
}

function stackExcerpt(issue, max = 15) {
  const st = issue.sample?.error?.stack;
  if (!st) return '';
  return st.split('\n').slice(0, max + 1).join('\n');
}

export function buildPrompt(issue) {
  const s = issue.sample || {};
  const frames = parseStack(s.error?.stack).filter((f) => f.inApp).slice(0, 5).map((f) => `${f.fn} (${shortPath(f.file)}:${f.line})`);
  const ctx = {
    service: issue.service, env: issue.env, title: issue.title, type: issue.type, culprit: issue.culprit,
    errorMessage: s.error?.message, errorCode: s.error?.code, cause: s.error?.cause?.message,
    occurrences: issue.count, affectedUsers: issue.users, firstSeen: issue.firstSeen, lastSeen: issue.lastSeen, regressions: issue.regressions,
    request: s.method || s.route ? { method: s.method, route: s.route, status: s.status } : undefined,
    appFrames: frames,
  };
  return {
    system: 'You are a senior Node.js site reliability engineer. You explain production errors to a small team in plain English and give the most likely cause and a concrete fix. Only use the facts given; if unsure, say what to check. Reply with JSON only.',
    user: `Production error report:\n${JSON.stringify(ctx, null, 2)}\n\nStack trace (top):\n${stackExcerpt(issue)}\n\nReturn JSON: {"summary": "one sentence, what broke", "likelyCause": "1-2 sentences", "suggestedFix": "concrete steps, max 3 sentences", "severity": "low|medium|high|critical", "customerImpact": "who/what is affected"}`,
  };
}

export function parseInsight(text) {
  const clean = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const j = JSON.parse(clean.slice(clean.indexOf('{'), clean.lastIndexOf('}') + 1));
  for (const k of ['summary', 'likelyCause', 'suggestedFix']) {
    if (typeof j[k] !== 'string' || j[k].trim().length < 5) throw new Error(`AI insight missing ${k}`);
  }
  const severity = SEVERITIES.includes(String(j.severity).toLowerCase()) ? String(j.severity).toLowerCase() : 'medium';
  return {
    summary: j.summary.trim().slice(0, 400),
    likelyCause: j.likelyCause.trim().slice(0, 800),
    suggestedFix: j.suggestedFix.trim().slice(0, 1200),
    severity,
    customerImpact: String(j.customerImpact || '').slice(0, 400),
  };
}

/**
 * @param {object} issue  issue row from the store (with sample)
 * @param {{ai?: {generate:Function}|null}} o
 * @returns {Promise<{insight:object, source:string}>}  source: "ai:<model>" | "rules"
 */
export async function explainIssue(issue, { ai = null, onError } = {}) {
  if (ai) {
    try {
      const p = buildPrompt(issue);
      const r = await ai.generate({ system: p.system, messages: [{ role: 'user', content: p.user }], json: true, maxTokens: 1024, temperature: 0.2, parse: parseInsight });
      return { insight: { ...r.data, source: `ai:${r.target}` }, source: `ai:${r.target}` };
    } catch (err) {
      onError?.(err);
    }
  }
  const insight = ruleInsight(issue);
  return { insight, source: 'rules' };
}
