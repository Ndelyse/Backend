'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { env, ROOT } = require('./env');
const store = require('./store');
const { pool } = require('./database');
const { parseCookies, parseRequest, sendJson, ApiError } = require('./http');
const auth = require('./auth');
const routes = require('./routes');
const services = require('./services');

const DIST = process.env.CINENOVA_CLIENT_DIR || path.resolve(ROOT, '../client/dist');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.txt': 'text/plain' };

function serveFile(req, res, file, { cache = false } = {}) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      if (!res.headersSent) res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache ? 'public, max-age=604800' : 'no-cache' };
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range) { // video seeking needs Range support
      let start = range[1] === '' ? Math.max(0, st.size - Number(range[2])) : Number(range[1]);
      let end = range[1] === '' || range[2] === '' ? st.size - 1 : Math.min(Number(range[2]), st.size - 1);
      if (start >= st.size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      return req.method === 'HEAD' ? res.end() : fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'Content-Length': st.size });
    return req.method === 'HEAD' ? res.end() : fs.createReadStream(file).pipe(res);
  });
  return true;
}
const exists = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
const inside = (base, f) => f === base || f.startsWith(base + path.sep);

async function handleApi(req, res, url, name) {
  const handler = routes[name];
  if (!handler) return sendJson(res, { success: false, error: 'Not found.' }, 404);
  const ctx = { req, res, url, method: req.method, sid: parseCookies(req.headers.cookie)[auth.COOKIE], session: {}, setCookie: null, query: {}, body: {}, files: {} };
  let sessionSaveAttempted = false;
  try {
    Object.assign(ctx, await parseRequest(req, url));
    await auth.loadSession(ctx);
    if (ctx.method === 'POST') { // PHP-style method override
      const o = String(ctx.body._method || ctx.query._method || '').toUpperCase();
      if (['PUT', 'PATCH', 'DELETE'].includes(o)) ctx.method = o;
    }
    const result = await handler(ctx, req);
    sessionSaveAttempted = true;
    await auth.saveSession(ctx);
    if (ctx.setCookie) res.setHeader('Set-Cookie', ctx.setCookie);
    sendJson(res, result, 200);
  } catch (e) {
    if (!sessionSaveAttempted) {
      sessionSaveAttempted = true;
      try { await auth.saveSession(ctx); }
      catch (sessionError) { console.error('Could not persist API session:', sessionError); e = sessionError; }
    }
    if (ctx.setCookie) res.setHeader('Set-Cookie', ctx.setCookie);
    if (e instanceof ApiError) return sendJson(res, { success: false, error: e.message, ...e.extra }, e.status);
    console.error(e);
    sendJson(res, { success: false, error: env('APP_DEBUG', false) ? String(e.message) : 'Server error.' }, 500);
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    let pathname = decodeURIComponent(url.pathname);

    // API (also accepts the legacy /backend/api/*.php URLs)
    const m = /^\/(?:backend\/)?api\/(.+?)(?:\.php)?\/?$/.exec(pathname);
    if (m) return handleApi(req, res, url, m[1]);

    // Uploaded media
    if (pathname.startsWith('/uploads/')) {
      const f = path.join(store.UPLOAD_ROOT, pathname.slice('/uploads/'.length));
      if (inside(store.UPLOAD_ROOT, f) && /\.(mp4|webm|mkv|mov|m4v|jpe?g|png|webp)$/i.test(f) && serveFile(req, res, f, { cache: true })) return;
      res.writeHead(404); return res.end('Not found');
    }

    // Built React app (+ SPA fallback so client-side routes work on refresh)
    const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
    const f = path.join(DIST, rel);
    if (inside(DIST, f) && exists(f)) return serveFile(req, res, f, { cache: /\/assets\//.test(pathname) });
    if (path.extname(pathname) && !pathname.endsWith('.html')) { res.writeHead(404); return res.end('Not found'); }
    const index = path.join(DIST, 'index.html');
    if (exists(index)) return serveFile(req, res, index);
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    res.end('CineNova API is running. Build the client first: cd client && npm install && npm run build');
  } catch (e) { console.error(e); if (!res.headersSent) { res.writeHead(500); } res.end('Server error'); }
});
server.requestTimeout = 0; // allow multi-GB video uploads
server.headersTimeout = 60000;

const PORT = Number(env('PORT', 3000));
async function start() {
  await store.initialize();
  await auth.initialize();
  await auth.seedAdmin();
  await services.initialize();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, resolve);
  });
  console.log(`CineNova running on http://localhost:${PORT}`);
  return server;
}

if (require.main === module) {
  start().catch(async (error) => {
    console.error('CineNova startup failed:', error);
    await pool.end();
    process.exitCode = 1;
  });
}
server.start = start;
module.exports = server;
