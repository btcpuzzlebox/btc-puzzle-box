'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const hasJq = spawnSync('jq', ['--version']).status === 0;

test('README line 3 holds the badges in order: Repo visits, Repo clones, Downloads, Tests', () => {
  const line = read('README.md').split('\n')[2];
  const names = [...line.matchAll(/\[!\[([^\]]+)\]/g)].map((m) => m[1]);
  assert.deepStrictEqual(names, ['Repo visits', 'Repo clones', 'Downloads', 'Tests']);
  const dl = line.match(/\[!\[Downloads\]\(([^)]*)\)\]\(([^)]*)\)/);
  assert.ok(dl, 'Downloads badge present');
  assert.match(decodeURIComponent(dl[1]), /traffic\/badges\/downloads\.json/);
  assert.match(dl[1], /img\.shields\.io\/endpoint/);
  assert.match(dl[1], /logo=github/);
  assert.strictEqual(dl[2], 'https://github.com/btcpuzzlebox/btc-puzzle-box/releases');
});

test('traffic.yml writes the capitalized labels and the downloads step needs no TRAFFIC_TOKEN', () => {
  const yml = read('.github/workflows/traffic.yml');
  assert.ok(yml.includes('"Repo visits"') && yml.includes('"Repo clones"'));
  assert.ok(!yml.includes('"repo visits"') && !yml.includes('"repo clones"'));
  const step = yml.split('- name: Count the app downloads')[1].split('- name: Commit when')[0];
  assert.ok(step, 'downloads step present');
  assert.ok(!step.includes('TRAFFIC_TOKEN'));
  assert.ok(step.includes('github.token'));
});

test('traffic.yml has two daily schedules', () => {
  const yml = read('.github/workflows/traffic.yml');
  const crons = [...yml.matchAll(/^\s*- cron: "([^"]*)"/gm)].map((m) => m[1]);
  assert.strictEqual(crons.length, 2);
  const parts = crons.map((c) => c.match(/^(\d+) (\d+) \* \* \*$/));
  assert.ok(parts.every(Boolean), 'each cron is M H * * *');
  assert.notStrictEqual(parts[0][2], parts[1][2], 'the two runs are at different hours');
  assert.ok(parts.every((p) => Number(p[2]) >= 11), 'both runs come after the ~11:00 UTC Insights update');
  assert.match(yml, /^\s*workflow_dispatch:/m);
});

const filter = () => read('.github/workflows/traffic.yml').match(/DOWNLOADS_FILTER='([^']*)'/)[1];

test('the downloads filter counts installers and the portable app, not checksums', { skip: !hasJq && 'jq not installed' }, () => {
  const a = (name, n) => ({ name, download_count: n });
  const pages = [
    [{ assets: [a('app-1.AppImage', 1), a('app-1.deb', 2), a('SHA256SUMS', 100), a('SHA256SUMS.asc', 100)] }],
    [{ assets: [a('app-1-setup.exe', 4), a('APP-1-WIN-X64.ZIP', 8), a('notes.txt', 100), a('app.deb.sig', 100)] }, { assets: [a('x.APPIMAGE', 16)] }, {}],
  ];
  const r = spawnSync('jq', ['-s', '-c', filter()], { input: pages.map((p) => JSON.stringify(p)).join('\n'), encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), { schemaVersion: 1, label: 'Downloads', message: '31', color: 'blue' });
});

test('the badge files parse, have schemaVersion 1 and the expected labels', () => {
  for (const [f, label] of [['visits', 'Repo visits'], ['clones', 'Repo clones'], ['downloads', 'Downloads']]) {
    const j = JSON.parse(read(`traffic/badges/${f}.json`));
    assert.strictEqual(j.schemaVersion, 1);
    assert.strictEqual(j.label, label);
    assert.match(j.message, /^\d+$/);
  }
});
