import express from 'express';
import { Router } from 'express';
import { asyncHandler, AppError } from '../middleware/errors.js';
import { requireCronSecret } from '../middleware/auth.js';
import { getConfig } from '../config/env.js';
import {
  getWebhookEvent,
  ingestWebhook,
  listWebhookEvents,
  retryWebhookEvent,
} from '../modules/webhooks/webhook.service.js';

export function webhooksRouter() {
  const r = Router();

  // Raw-body ingestion: signature is verified over the exact bytes received.
  // This router must be mounted BEFORE the global JSON parser in app.js.
  r.post('/:provider', express.raw({ type: 'application/json', limit: '1mb' }), asyncHandler(async (req, res) => {
    if (!getConfig().webhookSecret) {
      throw new AppError(503, 'secret_not_configured', 'WEBHOOK_SECRET is not configured');
    }
    const { duplicate, event } = await ingestWebhook({
      provider: req.params.provider,
      rawBody: req.body,
      signature: req.get('x-webhook-signature') || '',
    });
    res.status(200).json({ duplicate, event });
  }));

  r.get('/', asyncHandler(async (req, res) => {
    res.json({ webhook_events: await listWebhookEvents({ status: req.query.status }) });
  }));

  r.get('/:id', asyncHandler(async (req, res) => {
    res.json({ webhook_event: await getWebhookEvent(req.params.id) });
  }));

  r.post('/:id/retry', requireCronSecret, asyncHandler(async (req, res) => {
    res.json({ webhook_event: await retryWebhookEvent(req.params.id) });
  }));

  return r;
}
