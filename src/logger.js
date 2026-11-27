// createLogger(): a Winston logger with the boring-but-critical parts done right:
// errors normalized (any call style), request context attached, secrets redacted,
// pretty console in dev / JSON in prod, rotating files, and HTTP shipping to
// Logtail (Better Stack), Sentry and/or the self-hosted collector.
import os from 'node:os';
import path from 'node:path';
import winston from 'winston';
import { getContext } from './context.js';
import { createRedactor, serializeError } from './redact.js';
import { loggerOptionsFromEnv, LEVELS } from './config.js';
import { LogtailTransport } from './transports/logtail.js';
import { SentryTransport } from './transports/sentry.js';
import { CollectorTransport } from './transports/collector.js';

const LEVEL = Symbol.for('level');
const MESSAGE = Symbol.for('message');
const SPLAT = Symbol.for('splat');
const ERROR_KEYS = ['err', 'error', 'exception'];
const STACK_LINE = /\n\s+at /;

function typeFromStack(stack) {
  const m = /^([A-Za-z_$][\w$.]*)(?: \[[^\]]+\])?:/.exec(String(stack || ''));
  return m ? m[1] : 'Error';
}

/**
 * Finds the Error in whatever call style was used and stores it as `info.error`
 * (plain object: type, message, stack, code, cause...). Supported:
 *   logger.error(err) | logger.error('msg', err) | logger.error('msg', { err }) | { error } | child loggers
 */
export const captureErrors = winston.format((info) => {
  let err = null;
  let out = info;
  if (info instanceof Error) {
    err = info;
    // logger.error(err): Winston passes the Error itself; its enumerable props belong to the error
    out = { level: info.level, message: info.message };
    out[LEVEL] = info[LEVEL];
    if (info[SPLAT]) out[SPLAT] = info[SPLAT];
  } else {
    for (const k of ERROR_KEYS) {
      if (info[k] instanceof Error) { err = info[k]; delete info[k]; break; }
    }
    if (!err && Array.isArray(info[SPLAT])) {
      err = info[SPLAT].find((x) => x instanceof Error) || null;
      if (err) {
        // Winston merged the error into the record: undo it so the message stays the developer's text
        const suffix = ` ${err.message}`;
        if (typeof info.message === 'string' && info.message !== err.message && info.message.endsWith(suffix)) info.message = info.message.slice(0, -suffix.length);
        delete info.stack;
        delete info.cause;
        for (const k of Object.keys(err)) if (info[k] === err[k]) delete info[k];
      }
    }
    if (!err && typeof info.stack === 'string' && STACK_LINE.test(info.stack)) {
      // child logger / format.errors() style: message + stack on the record
      info.error = { type: typeFromStack(info.stack), message: String(info.message ?? ''), stack: info.stack };
      delete info.stack;
      return info;
    }
  }
  if (err) {
    out.error = serializeError(err);
    if (out.message === undefined || out.message === '' || (typeof out.message === 'object')) out.message = err.message;
  }
  return out;
});

export const addContext = winston.format((info, base = {}) => {
  const ctx = getContext();
  if (ctx) for (const k of Object.keys(ctx)) if (info[k] === undefined && !k.startsWith('_')) info[k] = ctx[k];
  for (const k of Object.keys(base)) if (info[k] === undefined && base[k] !== undefined) info[k] = base[k];
  return info;
});

export const redactFormat = winston.format((info, { redact }) => {
  for (const k of Object.keys(info)) {
    if (k === 'level' || k === 'timestamp') continue;
    if (k === 'message') { info.message = typeof info.message === 'string' ? redact.string(info.message) : redact(info.message); continue; }
    if (redact.isSensitiveKey(k)) { info[k] = '[REDACTED]'; continue; }
    info[k] = redact(info[k]);
  }
  return info;
});

const COLORS = { error: 31, warn: 33, info: 32, http: 36, verbose: 35, debug: 34, silly: 90 };
const HIDDEN = new Set(['level', 'message', 'timestamp', 'service', 'env', 'release', 'host', 'pid', 'error', 'requestId']);

export function prettyFormat({ colors = process.stdout.isTTY && !process.env.NO_COLOR } = {}) {
  const c = (code, s) => (colors ? `\x1b[${code}m${s}\x1b[0m` : s);
  return winston.format.printf((info) => {
    const time = String(info.timestamp || '').slice(11, 23);
    const lv = c(COLORS[info.level] || 37, info.level.toUpperCase().padEnd(5));
    const extras = {};
    for (const k of Object.keys(info)) if (!HIDDEN.has(k)) extras[k] = info[k];
    let line = `${c(90, time)} ${lv} ${info.message}`;
    if (info.requestId) line += c(90, ` req=${String(info.requestId).slice(0, 8)}`);
    if (Object.keys(extras).length) line += ` ${c(90, JSON.stringify(extras))}`;
    if (info.error) {
      const e = info.error;
      const stack = e.stack || `${e.type}: ${e.message}`;
      line += `\n${c(31, stack.split('\n').slice(0, 12).join('\n'))}`;
      if (e.cause) line += `\n${c(90, `  caused by: ${e.cause.type || 'Error'}: ${e.cause.message ?? JSON.stringify(e.cause)}`)}`;
    }
    return line;
  });
}

/**
 * @param {object} o
 * @param {string} [o.service]  shown on every line and used for grouping
 * @param {string} [o.env] @param {string} [o.release] @param {string} [o.level]
 * @param {'pretty'|'json'} [o.format]
 * @param {boolean} [o.console]
 * @param {{dir:string,maxSizeMB?:number,maxFiles?:number}|false} [o.file]
 * @param {object|false} [o.logtail]  { sourceToken, endpoint?, level? }
 * @param {object|false} [o.sentry]   { dsn, level?, sampleRate?, maxPerMinute?, dedupeMs? }
 * @param {object|false} [o.collector] { url, token?, level? }
 * @param {{keys?:string[],emails?:boolean}} [o.redact]
 * @param {import('winston-transport')[]} [o.transports]  extra transports
 * @param {Function} [o.fetchImpl]  for tests
 */
export function createLogger(o = {}) {
  const env = o.env || process.env.NODE_ENV || 'development';
  const service = o.service || 'app';
  const level = o.level || (env === 'production' ? 'info' : 'debug');
  const fmt = o.format || (env === 'production' ? 'json' : 'pretty');
  const redact = createRedactor(o.redact || {});
  const base = { service, env, release: o.release, host: o.host ?? os.hostname(), pid: process.pid };
  const transports = [];
  const net = { fetchImpl: o.fetchImpl, retryBaseMs: o.retryBaseMs, flushIntervalMs: o.flushIntervalMs };
  for (const k of Object.keys(net)) if (net[k] === undefined) delete net[k];

  if (o.console !== false) {
    transports.push(new winston.transports.Console({
      format: fmt === 'json' ? winston.format.json() : prettyFormat(o.colors === undefined ? {} : { colors: o.colors }),
    }));
  }
  if (o.file && o.file.dir) {
    const maxsize = (o.file.maxSizeMB ?? 20) * 1024 * 1024;
    const maxFiles = o.file.maxFiles ?? 10;
    transports.push(new winston.transports.File({ filename: path.join(o.file.dir, `${service}.log`), maxsize, maxFiles, tailable: true, format: winston.format.json() }));
    transports.push(new winston.transports.File({ filename: path.join(o.file.dir, `${service}.error.log`), level: 'error', maxsize, maxFiles, tailable: true, format: winston.format.json() }));
  }
  if (o.logtail) transports.push(new LogtailTransport({ ...net, ...o.logtail }));
  if (o.sentry) transports.push(new SentryTransport({ ...net, release: o.release, environment: env, ...o.sentry }));
  if (o.collector) transports.push(new CollectorTransport({ ...net, ...o.collector }));
  if (Array.isArray(o.transports)) transports.push(...o.transports);

  const logger = winston.createLogger({
    levels: LEVELS,
    level,
    exitOnError: false,
    format: winston.format.combine(
      captureErrors(),
      winston.format.timestamp(),
      addContext(base),
      redactFormat({ redact }),
    ),
    transports,
  });

  /** Wait until queued logs are delivered (call before process exit, at the end of a Lambda/cron run). */
  logger.flush = async (timeoutMs = 5_000) => {
    await new Promise((r) => setImmediate(r));
    const pending = logger.transports.filter((t) => typeof t.flush === 'function').map((t) => t.flush());
    let timer;
    await Promise.race([Promise.allSettled(pending), new Promise((r) => { timer = setTimeout(r, timeoutMs); })]);
    clearTimeout(timer);
  };

  /** Report a caught error without rethrowing it. */
  logger.captureException = (err, meta = {}) => {
    const e = err instanceof Error ? err : new Error(typeof err === 'string' ? err : JSON.stringify(err));
    logger.error(meta.message || e.message, { ...meta, err: e });
  };

  /** Delivery counters per HTTP destination (sent, failed, spooled, dropped, lastError...). */
  logger.shippingStats = () => Object.fromEntries(logger.transports.filter((t) => t.stats).map((t) => [t.name, { ...t.stats, queue: t.queue.length }]));

  return logger;
}

/** createLogger() configured from environment variables (see .env.example). */
export function createLoggerFromEnv(env = process.env, overrides = {}) {
  return createLogger({ ...loggerOptionsFromEnv(env), ...overrides });
}

export { MESSAGE };
