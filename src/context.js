// Request-scoped context (request id, user, route) that every log line picks up automatically,
// even from deep inside services that never see `req`.
import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();

/** Current context object (mutable) or undefined outside a request/job. */
export const getContext = () => als.getStore();

/** Run `fn` with a fresh context that inherits the current one. Use for jobs, queue consumers, cron. */
export function runWithContext(ctx, fn) {
  const parent = als.getStore();
  return als.run({ ...(parent || {}), ...ctx }, fn);
}

/** Add fields to the current context (no-op outside one). */
export function setContext(fields) {
  const store = als.getStore();
  if (store) Object.assign(store, fields);
  return store;
}

/** Attach the signed-in user so every log and error of this request shows who was affected. */
export function setUser(user) {
  if (!user) return;
  const u = typeof user === 'object' ? { id: user.id ?? user._id ?? user.userId, email: user.email, plan: user.plan } : { id: user };
  for (const k of Object.keys(u)) if (u[k] === undefined) delete u[k];
  setContext({ user: u });
}
