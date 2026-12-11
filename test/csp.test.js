'use strict';
// The Content-Security-Policy <meta> of the app page and the web page: strict where it matters, and every origin the
// page code talks to is allowed (a new fetch to a new host without a policy change would fail only in the real app).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const policy = (html) => {
  const m = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/);
  assert.ok(m, 'no Content-Security-Policy meta');
  return Object.fromEntries(m[1].split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
};

for (const [name, file] of [['app page', ['app', 'index.html']], ['web page', ['site', 'index.html']]]) {
  test(`${name}: no unsafe script sources, no plugins, no base tag, no form posts`, () => {
    const csp = policy(read(...file));
    assert.ok(csp['script-src'], 'script-src is set');
    for (const bad of ["'unsafe-inline'", "'unsafe-eval'", '*', 'https:', 'http:']) assert.ok(!csp['script-src'].includes(bad), `script-src has ${bad}`);
    assert.deepStrictEqual(csp['object-src'], ["'none'"]);
    assert.deepStrictEqual(csp['base-uri'], ["'none'"]);
    assert.deepStrictEqual(csp['form-action'], ["'none'"]);
  });
}

test('app page: every https/wss origin in the page code is allowed by connect-src', () => {
  const connect = policy(read('app', 'index.html'))['connect-src'];
  const NOT_FETCHED = /^(https:\/\/(github\.com|www\.w3\.org|schema\.org|esm\.sh|static\.cloudflareinsights\.com|cloudflareinsights\.com)|http:\/\/www\.w3\.org)$/;   // links, XML namespaces, the vendored-away CDN, blocked beacon
  const files = fs.readdirSync(path.join(ROOT, 'app', 'src')).filter((f) => f.endsWith('.js')).map((f) => path.join('app', 'src', f));
  const missing = new Set();
  for (const f of files) {
    for (const m of read(f).matchAll(/\b(?:https|wss):\/\/[a-z0-9.-]+/gi)) {
      if (!NOT_FETCHED.test(m[0]) && !connect.includes(m[0])) missing.add(`${m[0]} (${f})`);
    }
  }
  assert.deepStrictEqual([...missing], []);
});

test('app page: the claim libraries load from verified bytes, so script-src needs blob: and no CDN', () => {
  const s = policy(read('app', 'index.html'))['script-src'];
  assert.ok(s.includes('blob:') && s.includes("'self'"));
  assert.ok(!s.some((x) => /esm\.sh/.test(x)));
});

test('local server sends framing and referrer headers', () => {
  const src = read('electron', 'server.js');
  assert.match(src, /'X-Frame-Options': 'DENY'/);
  assert.match(src, /frame-ancestors 'none'/);
  assert.match(src, /'Referrer-Policy': 'no-referrer'/);
});
