// Ships logs to the self-hosted collector (`logtrack serve`): one dashboard for all of a client's services.
import { BatchHttpTransport } from './batch-http.js';

export class CollectorTransport extends BatchHttpTransport {
  constructor(opts = {}) {
    if (!opts.url) throw new Error('CollectorTransport: url is required (COLLECTOR_URL)');
    super({ name: 'collector', batchSize: 100, ...opts });
    this.url = `${String(opts.url).replace(/\/+$/, '')}/api/ingest`;
    this.token = opts.token || '';
  }

  buildRequest(batch) {
    const headers = { 'content-type': 'application/json' };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    return { url: this.url, headers, body: JSON.stringify({ logs: batch }) };
  }
}
