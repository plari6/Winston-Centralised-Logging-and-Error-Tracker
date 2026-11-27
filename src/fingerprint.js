// Turns thousands of error events into a handful of "issues": the same bug with different
// user ids / order numbers / timestamps gets the same fingerprint.
import { createHash } from 'node:crypto';

const FRAME_RE = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/;

/** Parse a V8 stack trace into frames, newest first. */
export function parseStack(stack) {
  if (!stack || typeof stack !== 'string') return [];
  const frames = [];
  for (const line of stack.split('\n')) {
    if (!/^\s*at /.test(line)) continue;
    const m = FRAME_RE.exec(line);
    if (!m) {
      const fn = line.trim().slice(3);
      frames.push({ fn: fn || '<anonymous>', file: null, line: null, col: null, inApp: false });
      continue;
    }
    let fn = (m[1] || '<anonymous>').replace(/^async /, '').trim();
    let file = m[2].replace(/^file:\/\/\/?/, '').replace(/\\/g, '/');
    if (/^[A-Za-z]:\//.test(file) === false && m[2].startsWith('file:///')) file = `/${file}`;
    if (fn.startsWith('new ')) fn = fn.slice(4);
    const inApp = !file.includes('node_modules/') && !file.startsWith('node:') && !file.startsWith('internal/') && file !== '<anonymous>' && !file.startsWith('native');
    frames.push({ fn, file, line: Number(m[3]), col: Number(m[4]), inApp });
  }
  return frames;
}

/** Last two path segments: stable across machines (/app/src/x.js vs C:/dev/proj/src/x.js). */
export function shortPath(file) {
  if (!file) return '';
  const parts = file.split('/').filter(Boolean);
  return parts.slice(-2).join('/');
}

export function topFrame(frames) {
  return frames.find((f) => f.inApp && f.file) || frames.find((f) => f.file) || null;
}

/** Strip the variable parts of a message so "User 42 not found" == "User 77 not found". */
export function normalizeMessage(msg) {
  if (msg === undefined || msg === null) return '';
  return String(msg)
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<email>')
    .replace(/\bhttps?:\/\/[^\s'"`)]+/gi, '<url>')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '<ip>')
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi, '<hex>')
    .replace(/(['"`])([^'"`]*\d[^'"`]*)\1/g, '$1<val>$1')
    .replace(/\b\d+(?:\.\d+)?\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

const sha = (s) => createHash('sha1').update(s).digest('hex').slice(0, 16);

/**
 * Compute grouping info for one log record.
 * record: { service, level, message, error?: {type, message, stack}, fingerprint?: string|string[] }
 */
export function groupKey(record) {
  const service = record.service || 'unknown';
  const err = record.error && typeof record.error === 'object' ? record.error : null;
  const frames = parseStack(err?.stack);
  const top = topFrame(frames);
  const culprit = top ? `${top.fn} (${shortPath(top.file)}:${top.line})` : null;
  const type = err?.type || (err ? 'Error' : 'LogError');
  const rawMsg = err?.message || record.message || '';

  let parts;
  if (record.fingerprint) {
    parts = [service, ...[].concat(record.fingerprint).map(String)];
  } else if (err) {
    parts = [service, type, normalizeMessage(rawMsg), top ? `${top.fn}@${shortPath(top.file)}` : ''];
  } else {
    parts = [service, 'log', normalizeMessage(record.message)];
  }

  const msgOne = String(rawMsg).split('\n')[0];
  let title = err ? `${type}: ${msgOne}` : msgOne;
  // When the log message adds context ("Payment failed") keep it visible next to the error.
  // Not for the generic Express handler message: one bug can surface on many routes.
  if (err && record.kind !== 'request-error' && record.message && !String(record.message).includes(err.message || '\u0000') && record.message !== err.message) {
    title = `${String(record.message).split('\n')[0]} → ${title}`;
  }
  return {
    fingerprint: sha(parts.join('|')),
    title: title.slice(0, 240) || '(no message)',
    type,
    culprit,
    frames,
  };
}
