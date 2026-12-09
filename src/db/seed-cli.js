import { seedSystemAccounts } from './seed.js';
import { closePool } from '../config/pool.js';

seedSystemAccounts()
  .then(() => console.log('Seeded system accounts'))
  .catch((err) => {
    console.error('[seed] failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => closePool());
