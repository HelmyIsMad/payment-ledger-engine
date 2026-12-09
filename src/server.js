import app from './app.js';
import { getConfig } from './config/env.js';

const { port } = getConfig();
app.listen(port, () => {
  console.log(`[server] listening on http://127.0.0.1:${port} (db routes under /api)`);
});
