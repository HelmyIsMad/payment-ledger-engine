import { Router } from 'express';
import { asyncHandler } from '../middleware/errors.js';
import { requireCronSecret } from '../middleware/auth.js';
import { retryDueWebhookEvents, runReconciliation } from '../modules/webhooks/webhook.service.js';

/**
 * Serverless-safe scheduled work: no timers/intervals. Vercel Cron (or any
 * external scheduler) GETs these endpoints with the CRON_SECRET bearer,
 * which is exactly the Authorization header Vercel Cron sends automatically
 * when CRON_SECRET is set in the project environment.
 */
export function jobsRouter() {
  const r = Router();

  const reconcileHandler = asyncHandler(async (req, res) => {
    const body = req.body || {};
    const report = await runReconciliation({
      providerPayments: body.provider_payments || null,
      staleProcessingMinutes: body.stale_processing_minutes,
    });
    res.json({ reconciliation: report });
  });
  r.post('/reconciliation/run', requireCronSecret, reconcileHandler);
  r.get('/cron/reconcile', requireCronSecret, reconcileHandler);
  r.post('/cron/reconcile', requireCronSecret, reconcileHandler);

  const retryHandler = asyncHandler(async (req, res) => {
    const results = await retryDueWebhookEvents(20);
    res.json({ retried: results.length, webhook_events: results });
  });
  r.get('/cron/webhook-retries', requireCronSecret, retryHandler);
  r.post('/cron/webhook-retries', requireCronSecret, retryHandler);

  return r;
}
