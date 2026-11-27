// Better Stack Logs (Logtail) transport: HTTP ingestion API, JSON array of records with `dt`.
// Docs: https://betterstack.com/docs/logs/http-rest-api/
import { BatchHttpTransport, toPlain } from './batch-http.js';

export const LOGTAIL_DEFAULT_ENDPOINT = 'https://in.logs.betterstack.com';

export class LogtailTransport extends BatchHttpTransport {
  constructor(opts = {}) {
    if (!opts.sourceToken) throw new Error('LogtailTransport: sourceToken is required (LOGTAIL_SOURCE_TOKEN)');
    super({ name: 'logtail', batchSize: 100, ...opts });
    this.sourceToken = opts.sourceToken;
    let ep = opts.endpoint || LOGTAIL_DEFAULT_ENDPOINT;
    if (!/^https?:\/\//.test(ep)) ep = `https://${ep}`; // Better Stack shows the ingesting host without scheme
    this.endpoint = ep;
  }

  toRecord(info) {
    const { timestamp, level, message, ...rest } = toPlain(info);
    return { dt: timestamp, level, message, ...rest };
  }

  buildRequest(batch) {
    return {
      url: this.endpoint,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.sourceToken}` },
      body: JSON.stringify(batch),
    };
  }
}
