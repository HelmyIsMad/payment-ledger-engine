import { Router } from 'express';
import { asyncHandler } from '../middleware/errors.js';
import { requireIdempotencyKey } from '../middleware/idempotency.js';
import { executeIdempotent } from '../modules/payments/idempotency.service.js';
import {
  cancelPayment,
  executePayment,
  getPayment,
  listPayments,
  refundPayment,
} from '../modules/payments/payment.service.js';

function sendIdempotent(res, result) {
  if (result.replayed) res.set('Idempotent-Replay', 'true');
  return res.status(result.status).json(result.body);
}

export function paymentsRouter() {
  const r = Router();

  const createHandler = (type) => asyncHandler(async (req, res) => {
    const result = await executeIdempotent({
      scope: `POST /api/payments/${type}s`,
      key: req.idempotencyKey,
      payload: req.body || {},
      handler: (keyId) => executePayment({ ...(req.body || {}), type }, keyId),
    });
    sendIdempotent(res, result);
  });

  r.post('/charges', requireIdempotencyKey, createHandler('charge'));
  r.post('/transfers', requireIdempotencyKey, createHandler('transfer'));

  r.get('/', asyncHandler(async (req, res) => {
    res.json({ payments: await listPayments({ status: req.query.status, account_id: req.query.account_id }) });
  }));

  r.get('/:id', asyncHandler(async (req, res) => {
    res.json({ payment: await getPayment(req.params.id) });
  }));

  r.post('/:id/cancel', asyncHandler(async (req, res) => {
    res.json({ payment: await cancelPayment(req.params.id) });
  }));

  r.post('/:id/refund', requireIdempotencyKey, asyncHandler(async (req, res) => {
    const result = await executeIdempotent({
      scope: `POST /api/payments/${req.params.id}/refund`,
      key: req.idempotencyKey,
      payload: req.body || {},
      handler: () => refundPayment(req.params.id),
    });
    sendIdempotent(res, result);
  }));

  return r;
}
