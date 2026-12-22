import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inlineCode, toPageData, embedJSON, pluginZips } from '../lib/render.mjs';
import { loadContent } from '../lib/content.mjs';

const GALLERY = fileURLToPath(new URL('..', import.meta.url));
const ROOT = fileURLToPath(new URL('../..', import.meta.url));

test('embedJSON escapes script close', () => {
  const v = { x: '</script><b>', y: 'a\u2028b\u2029c' };
  const s = embedJSON(v);
  assert.ok(!s.includes('</script'));
  assert.ok(!s.includes('<'));
  assert.ok(!s.includes('\u2028') && !s.includes('\u2029'));
  assert.deepEqual(JSON.parse(s), v);
});

test('inlineCode reads repo files', () => {
  const root = mkdtempSync(join(tmpdir(), 'inline-'));
  mkdirSync(join(root, 'x/cli'), { recursive: true });
  const text = 'const s = `</script>&<`;\n';
  writeFileSync(join(root, 'x/cli/a.mjs'), text);
  const out = inlineCode({ places: ['script'], code: { script: 'x/cli/a.mjs' }, illustrative: {} }, root);
  assert.deepEqual(out, { script: { text, illustrative: false, path: 'x/cli/a.mjs' } });
});

test('inlineCode falls back to illustrative', () => {
  const out = inlineCode({ places: ['admin'], illustrative: { admin: '$x = 1;' } }, '/nonexistent');
  assert.deepEqual(out, { admin: { text: '$x = 1;', illustrative: true } });
});

test('toPageData inlines code for every possibility', () => {
  const data = toPageData(loadContent(), ROOT);
  assert.equal(data.possibilities.length, 7);
  assert.ok(data.shared.CRED);
  for (const p of data.possibilities) {
    for (const place of p.places) assert.equal(typeof p.code[place].text, 'string', `${p.id}/${place}`);
  }
});

test('toPageData names the release zip for each plugin place, from the zip builder list (ADR 0001 Amendment 5)', () => {
  const data = toPageData(loadContent(), ROOT);
  const zips = Object.fromEntries(data.possibilities.map((p) => [p.id, p.zips]));
  assert.deepEqual(zips, {
    alt: { admin: 'alt-text-sweep.zip' },
    gaps: {},
    tester: {},
    recording: { admin: 'recording-to-post.zip' },
    slack: {},
    brain: {},
    campaign: { admin: 'campaign-page.zip', editor: 'campaign-page-block.zip' },
  });
});

test('pluginZips matches a place only when its folder is one the builder zips', () => {
  const plugins = [{ slug: 'one', dir: 'x/wp-plugin', main: 'one.php' }];
  const dirs = { admin: 'wp-plugin/', editor: 'block-editor/', script: 'cli/' };
  assert.deepEqual(pluginZips({ repoDir: 'x', places: ['admin', 'editor', 'script'] }, dirs, plugins), { admin: 'one.zip' });
  assert.deepEqual(pluginZips({ repoDir: 'y', places: ['admin'] }, dirs, plugins), {});
});

test('build output', () => {
  execFileSync('node', [join(GALLERY, 'build.mjs')], { cwd: ROOT, stdio: 'pipe' });
  const html = readFileSync(join(GALLERY, 'dist/possibilities.html'), 'utf8');
  assert.ok(html.startsWith('<!--\ntitle: Things people build with the AI API\nslug: ai-api-possibilities\ntopic: wpe-platform\nformat: slides\nstatus: draft\n-->\n<!DOCTYPE html>'));
  assert.ok(html.includes('id="data"'));
  assert.ok(statSync(join(GALLERY, 'dist/possibilities.html')).size > 10000);
  const m = /^<!--\n([\s\S]*?)\n-->\n?([\s\S]*)$/.exec(html);
  assert.ok(m, 'deck frontmatter regex matches');
});

test('built page has no entity text (the deck host srcdoc decodes it)', () => {
  execFileSync('node', [join(GALLERY, 'build.mjs')], { cwd: ROOT, stdio: 'pipe' });
  const html = readFileSync(join(GALLERY, 'dist/possibilities.html'), 'utf8');
  const hits = html.match(/&#?[A-Za-z0-9]+;/g) ?? [];
  assert.deepEqual(hits, [], 'entity text in the page is decoded by esc_attr inside the iframe srcdoc, breaking JS and shown code');
});

test('embedJSON output round-trips through JSON.parse and has no ampersand', () => {
  const data = { s: 'a & b &amp; <x>' };
  const out = embedJSON(data);
  assert.ok(!out.includes('&'));
  assert.deepEqual(JSON.parse(out), data);
});

test('build exits 1 and prints errors when content is invalid', () => {
  const dir = mkdtempSync(join(tmpdir(), 'badcontent-'));
  mkdirSync(join(dir, 'possibilities'));
  const src = new URL('../content/', import.meta.url);
  writeFileSync(join(dir, 'shared.json'), readFileSync(new URL('shared.json', src)));
  for (const id of ['alt', 'gaps', 'tester', 'recording', 'slack', 'brain', 'campaign']) {
    const p = JSON.parse(readFileSync(new URL(`possibilities/${id}.json`, src), 'utf8'));
    if (id === 'tester') delete p.say;
    writeFileSync(join(dir, 'possibilities', `${id}.json`), JSON.stringify(p));
  }
  assert.throws(
    () => execFileSync('node', [join(GALLERY, 'build.mjs')], { cwd: ROOT, stdio: 'pipe', env: { ...process.env, GALLERY_CONTENT_DIR: dir, GALLERY_OUT: join(dir, 'out.html') } }),
    (e) => e.status === 1 && /tester/.test(String(e.stderr)) && /say/.test(String(e.stderr)),
  );
});
