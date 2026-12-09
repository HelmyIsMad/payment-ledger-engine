import { Router } from 'express';
import { asyncHandler, unprocessable } from '../middleware/errors.js';
import { getAccountBalance, getJournalEntry, postJournalEntry } from '../modules/ledger/ledger.service.js';

export function ledgerRouter() {
  const r = Router();

  // Core double-entry posting of a manual/adjustment journal entry.
  r.post('/journal-entries', asyncHandler(async (req, res) => {
    const { lines, memo, reference, metadata } = req.body || {};
    if (!Array.isArray(lines)) throw unprocessable('lines (array) is required', 'invalid_journal_lines');
    const entry = await postJournalEntry({ lines, memo, reference, source: 'manual', metadata: metadata || {} });
    res.status(201).json({ journal_entry: entry });
  }));

  r.get('/journal-entries/:id', asyncHandler(async (req, res) => {
    res.json({ journal_entry: await getJournalEntry(req.params.id) });
  }));

  r.get('/accounts/:id/balance', asyncHandler(async (req, res) => {
    res.json({ balance: await getAccountBalance(req.params.id) });
  }));

  return r;
}
