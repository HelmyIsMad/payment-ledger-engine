import { Router } from 'express';
import { asyncHandler } from '../middleware/errors.js';
import { createAccount, getAccount, getAccountBalance, listAccounts } from '../modules/ledger/ledger.service.js';

export function accountsRouter() {
  const r = Router();

  r.post('/', asyncHandler(async (req, res) => {
    const account = await createAccount(req.body || {});
    res.status(201).json({ account });
  }));

  r.get('/', asyncHandler(async (req, res) => {
    res.json({ accounts: await listAccounts() });
  }));

  r.get('/:id', asyncHandler(async (req, res) => {
    res.json({ account: await getAccount(req.params.id) });
  }));

  r.get('/:id/balance', asyncHandler(async (req, res) => {
    res.json({ balance: await getAccountBalance(req.params.id) });
  }));

  return r;
}
