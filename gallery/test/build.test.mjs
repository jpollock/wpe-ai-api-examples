import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inlineCode, toPageData, embedJSON, pluginZips, setupChecks, connections } from '../lib/render.mjs';
import { AUTH } from '../../scripts/handoffs.mjs';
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

// ADR 0001 Amendment 7: the setup check each place's folder carries, found at build time.
const ENV = 'node --env-file=.env check.mjs';
test('toPageData finds each place\'s setup check and its command (ADR 0001 Amendment 7)', () => {
  const data = toPageData(loadContent(), ROOT);
  const checks = Object.fromEntries(data.possibilities.map((p) => [p.id, p.checks]));
  assert.deepEqual(checks, {
    alt: { script: { folder: 'alt-text-sweep/cli/', command: 'node check.mjs', env: false } },
    gaps: { script: { folder: 'content-gaps/cli/', command: ENV, env: true }, node: { folder: 'content-gaps/server/', command: ENV, env: true } },
    tester: { script: { folder: 'chatbot-tester/cli/', command: ENV, env: true } },
    recording: {},
    slack: { bot: { folder: 'slack-answers/slack-bot/', command: ENV, env: true } },
    brain: { script: { folder: 'agency-brain/cli/', command: ENV, env: true } },
    campaign: {},
  });
});

test('setupChecks matches only a folder with a check.mjs, and the command follows .env.example', () => {
  const root = mkdtempSync(join(tmpdir(), 'checks-'));
  for (const d of ['x/cli', 'x/server', 'x/wp-plugin']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'x/cli/check.mjs'), '');
  writeFileSync(join(root, 'x/cli/.env.example'), '');
  writeFileSync(join(root, 'x/server/check.mjs'), '');
  const dirs = { script: 'cli/', node: 'server/', admin: 'wp-plugin/' };
  assert.deepEqual(setupChecks({ repoDir: 'x', places: ['script', 'node', 'admin'] }, dirs, root), {
    script: { folder: 'x/cli/', command: ENV, env: true },
    node: { folder: 'x/server/', command: 'node check.mjs', env: false },
  });
  assert.deepEqual(setupChecks({ repoDir: 'y', places: ['script'] }, dirs, root), {});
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

// ADR 0001 Amendment 8: each place's route to WP Engine AI, worked out from the code markers.
test('toPageData gives each place its connections (ADR 0001 Amendment 8)', () => {
  const data = toPageData(loadContent(), ROOT);
  const by = Object.fromEntries(data.possibilities.map((p) => [p.id, p]));
  const pick = (c) => ({
    handoffs: c.handoffs.map((h) => [h.n, h.cap, h.line]),
    exits: c.exits.map((e) => [e.file, e.auth]),
    without: c.without.map((w) => w.cap),
  });
  assert.deepEqual(pick(by.tester.connections.script), {
    handoffs: [[1, 'kb', 169], [2, 'agents', 83], [3, 'agents', 89], [4, 'chat', 50]],
    exits: [['chatbot-tester/cli/wpengine.mjs', 'API key']],
    without: ['kb', 'agents', 'chat'],
  });
  const site = "this site's WP Engine connection";
  assert.deepEqual(pick(by.recording.connections.admin), {
    handoffs: [[1, 'speech', 102], [2, 'chat', 121], [3, 'chat', 153], [4, 'speech', 232]],
    exits: [['recording-to-post/wp-plugin/includes/wpengine-site.php', site], ['recording-to-post/wp-plugin/includes/wpengine-site.php', site]],
    without: ['speech', 'chat', 'site'],
  });
  const tester = by.tester.connections.script;
  assert.equal(tester.file, 'chatbot-tester/cli/chatbot-tester.mjs');
  const testerText = readFileSync(join(ROOT, tester.file), 'utf8');
  assert.ok(testerText.endsWith('\n'));
  assert.equal(tester.lines, testerText.split('\n').length - 1, 'a trailing newline does not count as a line');
  assert.deepEqual(tester.via, ['HTTPS with AI_API_KEY']);
  assert.deepEqual(tester.front, []);
  assert.equal(typeof tester.without[0].text, 'string');
  for (const p of data.possibilities) {
    for (const place of Object.keys(p.code)) {
      const c = p.connections[place];
      assert.ok(c && c.handoffs.length > 0, `${p.id}/${place} has handoffs`);
      assert.ok(c.exits.length > 0, `${p.id}/${place} has exits`);
      for (const e of c.exits) assert.equal(e.auth, AUTH[p.credBy[place][0]], `${e.file}:${e.line}`);
    }
  }
});

test('a place with illustrative code gets null connections', () => {
  const { shared } = loadContent();
  const p = { id: 'fx', repoDir: 'fx', places: ['script'], credBy: { script: ['key'] }, code: {}, illustrative: { script: 'console.log(1)' } };
  assert.deepEqual(connections(p, shared, ROOT), { script: null });
});

test('without lists site last for a site-credential place, and never for a key place', () => {
  const data = toPageData(loadContent(), ROOT);
  for (const p of data.possibilities) {
    for (const [place, c] of Object.entries(p.connections)) {
      const caps = c.without.map((w) => w.cap);
      if (p.credBy[place][0] === 'site') assert.equal(caps.at(-1), 'site', `${p.id}/${place}`);
      else assert.ok(!caps.includes('site'), `${p.id}/${place}`);
      assert.equal(new Set(caps).size, caps.length, `${p.id}/${place} caps are distinct`);
    }
  }
});

test('the built page stays under 250 KB', () => {
  execFileSync('node', [join(GALLERY, 'build.mjs')], { cwd: ROOT, stdio: 'pipe' });
  assert.ok(statSync(join(GALLERY, 'dist/possibilities.html')).size < 250 * 1024);
});
