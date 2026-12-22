// ADR 0001 Amendment 9: an optional explainer video at the top of the gallery.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readExplainer } from '../lib/explainer.mjs';

const GALLERY = fileURLToPath(new URL('..', import.meta.url));
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const FIXTURE = join(GALLERY, 'test/fixtures/explainer.json');
const good = () => JSON.parse(readFileSync(FIXTURE, 'utf8'));

function build(env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'explainer-'));
  const out = join(dir, 'out.html');
  const base = { ...process.env, GALLERY_OUT: out };
  delete base.GALLERY_EXPLAINER;
  execFileSync('node', [join(GALLERY, 'build.mjs')], { cwd: ROOT, stdio: 'pipe', env: { ...base, ...env } });
  return readFileSync(out, 'utf8');
}

function settingsFile(obj) {
  const dir = mkdtempSync(join(tmpdir(), 'explainer-set-'));
  const f = join(dir, 'explainer.json');
  writeFileSync(f, JSON.stringify(obj));
  return f;
}

test('unset, the page has no video markup', () => {
  const html = build();
  assert.ok(!html.includes('<video'));
  assert.ok(!/class="[^"]*explainer/.test(html));
  assert.ok(!html.includes('{{EXPLAINER'), 'placeholders are removed');
});

test('set, the page has the video, captions track and poster from the settings file', () => {
  const html = build({ GALLERY_EXPLAINER: FIXTURE });
  const s = good();
  assert.ok(html.includes('<div class="intro">'), 'the intro is unchanged');
  const intro = html.indexOf('<div class="intro">');
  const band = html.indexOf('<section class="explainer" aria-labelledby="x-h">');
  const tiles = html.indexOf('<div class="showroom">');
  assert.ok(intro < band && band < tiles, 'the band sits between the intro and the tiles');
  assert.ok(html.includes(`<h2 id="x-h">${s.heading}</h2>`));
  const video = /<video [^>]*>/.exec(html)?.[0] ?? '';
  for (const attr of ['controls', 'preload="metadata"', 'playsinline', `poster="${s.poster}"`]) assert.ok(video.includes(attr), attr);
  assert.ok(html.includes(`<source src="${s.video}" type="video/mp4">`));
  assert.ok(html.includes(`<track kind="captions" srclang="en" label="English" src="${s.captions}" default>`));
  assert.ok(html.includes(`<p class="explainer-blurb">${s.blurb}</p>`));
  assert.ok(html.includes(`${s.length} · captions on`));
  assert.ok(html.includes(s.note));
  assert.deepEqual(html.match(/&#?[A-Za-z0-9]+;/g) ?? [], [], 'no entity text');
});

test('the note is optional', () => {
  const s = good();
  delete s.note;
  const html = build({ GALLERY_EXPLAINER: settingsFile(s) });
  assert.ok(html.includes('<video'));
  assert.ok(!html.includes('explainer-note'));
});

const bad = [
  ['missing field', (s) => delete s.captions, 'captions'],
  ['missing heading', (s) => delete s.heading, 'heading'],
  ['a > in the heading', (s) => (s.heading = 'Watch > read'), 'heading'],
  ['javascript: URL', (s) => (s.video = 'javascript:alert(1)'), 'video'],
  ['plain http to a non-local host', (s) => (s.poster = 'http://example.com/p.png'), 'poster'],
  ['protocol-relative URL', (s) => (s.video = '//example.com/v.mp4'), 'video'],
  ['length not m:ss', (s) => (s.length = '3 minutes'), 'length'],
  ['a < in the blurb', (s) => (s.blurb = 'Watch <this>'), 'blurb'],
  ['an & in the note', (s) => (s.note = 'Q&A'), 'note'],
  ['a quote in a URL', (s) => (s.captions = '/media/a"b.vtt'), 'captions'],
  ['an empty blurb', (s) => (s.blurb = ''), 'blurb'],
];

for (const [name, change, field] of bad) {
  test(`readExplainer refuses ${name}, naming the field`, () => {
    const s = good();
    change(s);
    assert.throws(() => readExplainer(settingsFile(s)), (e) => e.message.includes(`"${field}"`));
  });
}

test('readExplainer accepts local http with a port and https', () => {
  const s = good();
  s.video = 'http://localhost:10000/v.mp4';
  s.captions = 'http://127.0.0.1:8080/c.vtt';
  assert.equal(readExplainer(settingsFile(s)).video, 'http://localhost:10000/v.mp4');
});

test('build exits 1 naming the field when the settings are bad', () => {
  const s = good();
  s.length = 'long';
  assert.throws(() => build({ GALLERY_EXPLAINER: settingsFile(s) }), (e) => e.status === 1 && /GALLERY_EXPLAINER/.test(String(e.stderr)) && /"length"/.test(String(e.stderr)));
});

test('build exits 1 when the settings file is missing', () => {
  assert.throws(() => build({ GALLERY_EXPLAINER: '/nonexistent/explainer.json' }), (e) => e.status === 1 && /GALLERY_EXPLAINER/.test(String(e.stderr)));
});
