import express from 'express';
import { accountsRouter } from './routes/accounts.routes.js';
import { ledgerRouter } from './routes/ledger.routes.js';
import { paymentsRouter } from './routes/payments.routes.js';
import { webhooksRouter } from './routes/webhooks.routes.js';
import { jobsRouter } from './routes/jobs.routes.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';

/**
 * Builds the Express app without listening. Local dev runs src/server.js;
 * Vercel imports this app from api/index.js.
 */
export function createApp() {
  const app = express();
  app.disable('x-powered-by');

  const health = (req, res) => res.json({ status: 'ok', service: 'payment-ledger-engine' });
  app.get('/health', health);
  app.get('/api/health', health);

  // Webhooks FIRST: ingestion uses express.raw() and must see the exact
  // bytes before the JSON body parser consumes them.
  app.use('/api/webhooks', webhooksRouter());

  app.use(express.json({ limit: '1mb' }));
  app.use('/api', jobsRouter());
  app.use('/api/accounts', accountsRouter());
  app.use('/api/ledger', ledgerRouter());
  app.use('/api/payments', paymentsRouter());

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

export default createApp();
