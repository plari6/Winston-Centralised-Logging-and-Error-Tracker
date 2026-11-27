// Express (4 and 5) integration: request ids, access logs with route templates, and a
// final error handler that logs the full context but never leaks internals to the client.
import { randomUUID } from 'node:crypto';
import { runWithContext, getContext } from './context.js';

const SAFE_ID = /^[\w.:-]{1,128}$/;

/** First middleware: assigns/propagates X-Request-Id and opens the async context for this request. */
export function requestContext({ header = 'x-request-id', trustHeader = true, generateId = randomUUID } = {}) {
  return function requestContextMiddleware(req, res, next) {
    const incoming = trustHeader ? req.headers[header] : undefined;
    const id = typeof incoming === 'string' && SAFE_ID.test(incoming) ? incoming : generateId();
    req.id = id;
    res.setHeader(header, id);
    runWithContext({ requestId: id, method: req.method, path: (req.originalUrl || req.url || '').split('?')[0] }, () => next());
  };
}

/** "/orders/:id" instead of "/orders/8812" so dashboards group by endpoint, not by id. */
export function routeOf(req, status) {
  if (req.route?.path) {
    const p = typeof req.route.path === 'string' ? req.route.path : String(req.route.path);
    return `${req.baseUrl || ''}${p}` || '/';
  }
  if (status === 404) return '(unmatched)';
  return (req.originalUrl || req.url || '').split('?')[0];
}

function userOf(req, getUser) {
  const u = getUser ? getUser(req) : req.user;
  if (!u) return getContext()?.user;
  if (typeof u !== 'object') return { id: u };
  const out = { id: u.id ?? u._id ?? u.userId, email: u.email };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

/**
 * Access log on response finish: `GET /orders/:id 200 34ms`.
 * Level: http (normal), warn (5xx or slower than slowMs). 4xx stay at http to avoid noise.
 */
export function httpLogger(logger, { slowMs = 1_000, ignore = [/^\/health/, /^\/favicon/], getUser } = {}) {
  return function httpLoggerMiddleware(req, res, next) {
    const pathOnly = (req.originalUrl || req.url || '').split('?')[0];
    if (ignore.some((r) => (r instanceof RegExp ? r.test(pathOnly) : pathOnly === r))) return next();
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Math.round(Number(process.hrtime.bigint() - started) / 1e5) / 10;
      const status = res.statusCode;
      const route = routeOf(req, status);
      const slow = durationMs >= slowMs;
      const level = status >= 500 || slow ? 'warn' : 'http';
      logger.log(level, `${req.method} ${route} ${status} ${Math.round(durationMs)}ms${slow ? ' (slow)' : ''}`, {
        kind: 'http',
        requestId: req.id,
        method: req.method,
        route,
        path: pathOnly,
        status,
        durationMs,
        slow: slow || undefined,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        contentLength: Number(res.getHeader('content-length')) || undefined,
        user: userOf(req, getUser),
      });
    });
    next();
  };
}

/**
 * Last middleware. 5xx -> logger.error with request context (creates/updates an issue);
 * 4xx -> logger.warn. Client gets `{ error: { message, status, requestId } }` - in production
 * 5xx messages are replaced by a generic text so stack details / SQL never reach the browser.
 */
export function errorHandler(logger, { expose = process.env.NODE_ENV !== 'production', getUser, bodyLimit = 4_000 } = {}) {
  // eslint-disable-next-line no-unused-vars
  return function errorHandlerMiddleware(err, req, res, next) {
    const raw = Number(err?.status ?? err?.statusCode);
    const status = raw >= 400 && raw <= 599 ? raw : 500;
    const route = routeOf(req, status);
    const requestId = req.id || getContext()?.requestId;
    const error = err instanceof Error ? err : new Error(typeof err === 'string' ? err : 'Non-error thrown');
    let body = req.body;
    if (body && typeof body === 'object' && JSON.stringify(body).length > bodyLimit) body = '[body too large]';
    const meta = {
      err: error,
      kind: 'request-error',
      status,
      requestId,
      method: req.method,
      route,
      path: (req.originalUrl || req.url || '').split('?')[0],
      query: req.query && Object.keys(req.query).length ? req.query : undefined,
      body: status >= 500 ? body : undefined,
      user: userOf(req, getUser),
      userAgent: req.headers['user-agent'],
      ip: req.ip,
    };
    if (status >= 500) logger.error(`${req.method} ${route} failed`, meta);
    else logger.warn(`${req.method} ${route} -> ${status}: ${error.message}`, { ...meta, err: undefined, errorMessage: error.message });

    if (res.headersSent) return next(err);
    const showMessage = status < 500 ? err?.expose !== false : expose;
    res.status(status).json({
      error: {
        message: showMessage ? error.message : 'Internal Server Error',
        status,
        requestId,
      },
    });
  };
}

/** Wrap a cron job / queue consumer so its logs carry a job id like requests carry a request id. */
export function traceJob(name, fn) {
  return (...args) => runWithContext({ job: name, jobRunId: randomUUID().slice(0, 8) }, () => fn(...args));
}
