'use strict';
// Tiny loopback HTTP server that serves ./app and accepts the app's log bridge.
// Replaces the old Python server so no Python is needed. The web app is served from
// http://127.0.0.1 exactly as before, so WebGPU / secure-context behaviour is unchanged.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

function startServer({ root, port = 0, onLog = () => {}, install = () => ({}) }) {
  const host = '127.0.0.1';
  const rootResolved = path.resolve(root);
  let actualPort = 0;

  const send = (res, code, body, headers = {}) => {
    // the page's own policy is a <meta> in app/index.html; these cover what a meta cannot (framing) and what it leaks
    res.writeHead(code, { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'", 'Referrer-Policy': 'no-referrer', ...headers });
    res.end(body);
  };

  const handler = async (req, res) => {
    // Host check blocks DNS-rebinding from web pages in the user's normal browser.
    const okHosts = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`];
    if (!okHosts.includes(req.headers.host || '')) return send(res, 403, 'forbidden');

    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname); }
    catch { return send(res, 400, 'bad request'); }

    if (req.method === 'POST') {
      const origin = req.headers.origin;
      if (pathname !== '/__puzzlebox_log' || (origin && origin !== `http://127.0.0.1:${actualPort}`)) {
        return send(res, 404, 'not found');
      }
      let size = 0; const chunks = [];
      req.on('data', (c) => { size += c.length; if (size > 16384) req.destroy(); else chunks.push(c); });
      req.on('end', () => {
        try {
          const line = String(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}').line || '').trim();
          if (line) onLog(line);
          send(res, 204, '');
        } catch { send(res, 400, 'bad request'); }
      });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed');
    // this install's public settings for the page (the claim key's PUBLIC part only; nothing secret is ever served)
    if (pathname === '/__install.json') {
      let body; try { body = JSON.stringify(install() || {}); } catch { body = '{}'; }
      return send(res, 200, req.method === 'HEAD' ? '' : body, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    }
    if (pathname.includes('\0')) return send(res, 400, 'bad request');

    let file = path.join(rootResolved, pathname);
    if (file !== rootResolved && !file.startsWith(rootResolved + path.sep)) return send(res, 403, 'forbidden');
    try {
      if ((await fs.promises.stat(file)).isDirectory()) file = path.join(file, 'index.html');
      const data = await fs.promises.readFile(file);
      send(res, 200, req.method === 'HEAD' ? '' : data, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
    } catch { send(res, 404, 'not found'); }
  };

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => { handler(req, res).catch(() => send(res, 500, 'error')); });
    server.once('error', reject);
    server.listen(port, host, () => {
      actualPort = server.address().port;
      resolve({ port: actualPort, origin: `http://${host}:${actualPort}`, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

module.exports = { startServer };
