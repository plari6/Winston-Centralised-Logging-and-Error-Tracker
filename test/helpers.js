import http from 'node:http';
import Transport from 'winston-transport';

/** Captures every record a logger emits (JSON-cloned, Symbols dropped). */
export class MemoryTransport extends Transport {
  constructor(opts) { super(opts); this.records = []; }
  log(info, cb) { this.records.push(JSON.parse(JSON.stringify(info))); cb(); }
}

/**
 * Programmable fake HTTP endpoint. `respond(req, body, n)` returns {status, headers, body} (default 200).
 */
export function fakeServer(respond = () => ({ status: 200 })) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let json;
      try { json = JSON.parse(raw); } catch { json = undefined; }
      const call = { method: req.method, url: req.url, headers: req.headers, raw, json };
      calls.push(call);
      const r = respond(call, calls.length) || {};
      res.writeHead(r.status || 200, { 'content-type': 'application/json', ...(r.headers || {}) });
      res.end(r.body ?? '{}');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  })));
}

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
