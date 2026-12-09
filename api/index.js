import app from '../src/app.js';

// Vercel serverless entrypoint: the Express app is the handler.
// Locally, src/server.js listens on PORT instead (same app).
// The shim strips an /api/index prefix if a rewrite ever surfaces it in
// req.url, so Express routing always sees the original API path.
export default function handler(req, res) {
  if (req.url && req.url.startsWith('/api/index')) {
    const rest = req.url.slice('/api/index'.length).replace(/^\.js(?=\/|$)/, '');
    req.url = rest.startsWith('/') && rest.length > 1 ? rest : rest || '/';
    if (req.url === '/') req.url = req.originalUrl && !req.originalUrl.startsWith('/api/index') ? req.originalUrl : '/api/health';
  }
  return app(req, res);
}
