// Removes secrets and personal data from log records before they leave the process.
// Two layers: sensitive KEY names (password, token, authorization...) and VALUE patterns
// (bearer tokens, JWTs, card numbers, API keys) found inside any string.

export const DEFAULT_REDACT_KEYS = [
  'password', 'passwd', 'pwd', 'secret', 'token', 'accesstoken', 'refreshtoken', 'idtoken',
  'apikey', 'api_key', 'authorization', 'cookie', 'setcookie', 'set-cookie', 'xapikey', 'x-api-key',
  'clientsecret', 'privatekey', 'creditcard', 'cardnumber', 'cvv', 'cvc', 'ssn', 'iban', 'pin',
  'sessionid', 'session', 'otp', 'dsn',
];

const MASK = '[REDACTED]';

const PATTERNS = [
  // Authorization: Bearer xxx / Basic xxx
  { re: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, to: (_m, s) => `${s} ${MASK}` },
  // JWT
  { re: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, to: () => '[JWT]' },
  // Common provider keys (Stripe, OpenAI-style, Google, GitHub, Slack, AWS)
  { re: /\b(sk|rk|pk)_(live|test)_[A-Za-z0-9]{10,}\b/g, to: () => '[API_KEY]' },
  { re: /\bsk-[A-Za-z0-9_-]{20,}\b/g, to: () => '[API_KEY]' },
  { re: /\bAIza[0-9A-Za-z_-]{30,}\b/g, to: () => '[API_KEY]' },
  { re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, to: () => '[API_KEY]' },
  { re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, to: () => '[API_KEY]' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, to: () => '[API_KEY]' },
  // Passwords inside connection strings: postgres://user:pass@host
  { re: /\b([a-z][a-z0-9+.-]*:\/\/[^:/\s@]+:)([^@\s/]+)(@)/gi, to: (_m, a, _p, c) => `${a}${MASK}${c}` },
  // key=value pairs in query strings / messages
  { re: /\b(password|passwd|pwd|token|api_?key|secret|access_token|refresh_token)=([^&\s"']+)/gi, to: (_m, k) => `${k}=${MASK}` },
  // Card numbers (13-19 digits, optional separators) validated with Luhn
  { re: /\b(?:\d[ -]?){12,18}\d\b/g, to: (m) => (luhn(m.replace(/[ -]/g, '')) ? '[CARD]' : m) },
];

export function luhn(digits) {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

const norm = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Build a redactor. `keys` are matched case/punctuation-insensitively ("X-Api-Key" == "xapikey").
 * `emails: true` also masks e-mail addresses (GDPR-strict clients).
 */
export function createRedactor({ keys = [], emails = false, maxDepth = 8, maxString = 8_000, maxArray = 100 } = {}) {
  const keySet = new Set([...DEFAULT_REDACT_KEYS, ...keys].map(norm));
  const patterns = emails
    ? [...PATTERNS, { re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, to: () => '[EMAIL]' }]
    : PATTERNS;

  function str(s) {
    let out = s.length > maxString ? `${s.slice(0, maxString)}…[truncated ${s.length - maxString} chars]` : s;
    for (const p of patterns) out = out.replace(p.re, p.to);
    return out;
  }

  function walk(value, depth, seen) {
    if (value === null || value === undefined) return value;
    const t = typeof value;
    if (t === 'string') return str(value);
    if (t === 'number' || t === 'boolean') return value;
    if (t === 'bigint') return value.toString();
    if (t === 'function' || t === 'symbol') return undefined;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;
    if (seen.has(value)) return '[Circular]';
    if (depth >= maxDepth) return '[Object]';
    seen.add(value);
    let out;
    if (Array.isArray(value)) {
      out = value.slice(0, maxArray).map((v) => walk(v, depth + 1, seen));
      if (value.length > maxArray) out.push(`…${value.length - maxArray} more`);
    } else if (value instanceof Error) {
      out = walk(serializeError(value), depth, seen);
    } else if (value instanceof Map) {
      out = walk(Object.fromEntries(value), depth, seen);
    } else if (value instanceof Set) {
      out = walk([...value], depth, seen);
    } else {
      out = {};
      for (const k of Object.keys(value)) {
        if (keySet.has(norm(k))) { out[k] = MASK; continue; }
        const v = walk(value[k], depth + 1, seen);
        if (v !== undefined) out[k] = v;
      }
    }
    seen.delete(value);
    return out;
  }

  const redact = (value) => walk(value, 0, new WeakSet());
  redact.string = str;
  redact.isSensitiveKey = (k) => keySet.has(norm(k));
  return redact;
}

/** Plain-object copy of an Error, including code, cause chain and custom props (e.g. Axios status). */
export function serializeError(err, depth = 0) {
  if (!(err instanceof Error)) return err;
  const out = { type: err.name || err.constructor?.name || 'Error', message: String(err.message ?? '') };
  if (err.constructor?.name && err.constructor.name !== out.type && err.constructor.name !== 'Error') out.type = err.constructor.name;
  if (err.stack) out.stack = String(err.stack);
  for (const k of ['code', 'errno', 'syscall', 'address', 'port', 'status', 'statusCode', 'expose']) {
    if (err[k] !== undefined) out[k] = err[k];
  }
  // Axios-like response info without dumping the whole request object
  if (err.response && typeof err.response === 'object') {
    out.response = { status: err.response.status, statusText: err.response.statusText };
    if (err.config?.url) out.response.url = err.config.url;
  }
  for (const k of Object.keys(err)) {
    if (k in out || ['name', 'level', 'response', 'request', 'config', 'cause'].includes(k)) continue;
    const v = err[k];
    if (typeof v !== 'function') out[k] = v;
  }
  if (err.cause !== undefined && depth < 3) out.cause = err.cause instanceof Error ? serializeError(err.cause, depth + 1) : err.cause;
  if (err instanceof AggregateError && Array.isArray(err.errors)) {
    out.errors = err.errors.slice(0, 5).map((e) => serializeError(e, depth + 1));
  }
  return out;
}
