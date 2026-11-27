// Drop-in integration for an existing Express app (copy these lines into the client's server.js).
import express from 'express';
import { createLoggerFromEnv, requestContext, httpLogger, errorHandler, installProcessHandlers, setUser } from 'winston-error-tracker';

const logger = createLoggerFromEnv();          // reads SERVICE_NAME, LOGTAIL_SOURCE_TOKEN, SENTRY_DSN, COLLECTOR_URL...
installProcessHandlers(logger);                 // crashes + unhandled rejections are logged and flushed before exit

const app = express();
app.use(express.json());
app.use(requestContext());                      // X-Request-Id on every request and every log line
app.use(httpLogger(logger, { slowMs: 1000 }));  // "GET /orders/:id 200 34ms", slow requests flagged

// after your auth middleware: tag logs with the signed-in user (counts "users affected" per issue)
app.use((req, _res, next) => { if (req.user) setUser(req.user); next(); });

app.get('/orders/:id', async (req, res) => {
  logger.info('Loading order', { orderId: req.params.id });   // requestId + user added automatically
  res.json({ id: req.params.id });
});

app.post('/charge', async (req, res, next) => {
  try {
    throw new Error('Payment provider timeout');
  } catch (err) {
    logger.error('Charge failed', { err, amount: req.body?.amount }); // or just next(err)
    next(err);
  }
});

app.use(errorHandler(logger));                  // LAST: logs 5xx with full context, safe JSON to the client

app.listen(process.env.PORT || 3000, () => logger.info('API started'));
