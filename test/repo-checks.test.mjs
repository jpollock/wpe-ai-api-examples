import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadContent } from '../gallery/lib/content.mjs';
import { readHandoffs, readExits, validateHandoffs, AUTH } from '../scripts/handoffs.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// ---- helpers (ADR 0004: test/repo-checks.test.mjs) ----
const KEY = 'AI_API_KEY';

function withCode(content) {
  return content.possibilities.filter((p) => Object.keys(p.code ?? {}).length > 0);
}

function envNames(text) {
  return text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split('=')[0].trim()).filter(Boolean);
}

/** Rows of the "## Settings" table (| Variable | Folder | What it is |) as {name, folder}; header and separator skipped. */
function settingsRows(readme) {
  const lines = readme.split('\n');
  const start = lines.findIndex((l) => /^##\s+Settings\s*$/.test(l));
  if (start < 0) return [];
  const rows = [];
  let seenHeader = false;
  for (const l of lines.slice(start + 1)) {
    if (/^##\s/.test(l)) break;
    if (!l.trim().startsWith('|')) continue;
    const cells = l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.replace(/`/g, '').trim());
    if (/^:?-{2,}:?$/.test(cells[0])) continue;
    if (!seenHeader) { seenHeader = true; continue; }
    if (cells[0]) rows.push({ name: cells[0], folder: (cells[1] ?? '').replace(/\/+$/, '') });
  }
  return rows;
}

function filesUnder(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(full));
    else out.push(full);
  }
  return out;
}

export function checkCreds(content, repoRoot) {
  const errors = [];
  const { REPO_DIR } = content.shared;
  for (const p of withCode(content)) {
    for (const place of Object.keys(p.code)) {
      const where = `${p.id} / ${place}`;
      if (REPO_DIR[place] === undefined) { errors.push(`${where}: unknown place "${place}" (no REPO_DIR entry)`); continue; }
      const folder = path.join(repoRoot, p.repoDir, REPO_DIR[place]);
      const hasKey = (p.credBy?.[place] ?? []).includes('key');
      if (!fs.existsSync(folder)) { errors.push(`${where}: folder ${p.repoDir}/${REPO_DIR[place]} is missing`); continue; }
      if (hasKey) {
        const envFile = path.join(folder, '.env.example');
        if (!fs.existsSync(envFile)) { errors.push(`${where}: .env.example is missing`); continue; }
        const readmeFile = path.join(repoRoot, p.repoDir, 'README.md');
        const folderName = REPO_DIR[place].replace(/\/+$/, '');
        const settings = (fs.existsSync(readmeFile) ? settingsRows(fs.readFileSync(readmeFile, 'utf8')) : [])
          .filter((r) => r.folder === folderName).map((r) => r.name);
        const want = [KEY, ...settings.filter((n) => n !== KEY)].sort();
        const have = [...new Set(envNames(fs.readFileSync(envFile, 'utf8')))].sort();
        const extra = have.filter((n) => !want.includes(n));
        const missing = want.filter((n) => !have.includes(n));
        if (extra.length) errors.push(`${where}: .env.example has variables not in the README Settings table: ${extra.join(', ')}`);
        if (missing.length) errors.push(`${where}: .env.example is missing variables: ${missing.join(', ')}`);
      } else {
        for (const f of filesUnder(folder)) {
          if (fs.readFileSync(f, 'utf8').includes(KEY)) errors.push(`${where}: ${KEY} found in ${path.relative(repoRoot, f)} but credBy has no key`);
        }
      }
    }
  }
  return errors;
}

/** Whole-token match: the token may not touch a word character or a hyphen. */
export function hasToken(text, token) {
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w-])${esc}(?![\\w-])`).test(text);
}

export function checkRuns(content, repoRoot) {
  const errors = [];
  for (const p of withCode(content)) {
    (p.demo ?? []).forEach((frame, i) => {
      if (!frame.runs) return;
      const where = `${p.id} / demo frame ${i + 1}`;
      const [file, ...rest] = frame.runs.trim().split(/\s+/);
      if (path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) { errors.push(`${where}: runs path ${file} must be relative to the repo with no ".."`); return; }
      const full = path.join(repoRoot, file);
      if (!fs.existsSync(full)) { errors.push(`${where}: file ${file} does not exist`); return; }
      const text = fs.readFileSync(full, 'utf8');
      // Only bare --flag and subcommand tokens are checked; --flag=value and short flags like -s are not.
      for (const tok of rest.filter((t) => /^(--[\w-]+|[A-Za-z][\w-]*)$/.test(t))) {
        if (!hasToken(text, tok)) errors.push(`${where}: "${tok}" does not appear in ${file}`);
      }
    });
  }
  return errors;
}

export function checkStatus(content) {
  const errors = [];
  for (const p of content.possibilities) {
    if (p.status !== 'Exists') continue;
    for (const place of p.places ?? []) {
      if (!p.code?.[place]) errors.push(`${p.id} / ${place}: status is Exists but this place has no code`);
    }
  }
  return errors;
}

function listAll(root) { return filesUnder(root).map((f) => path.relative(root, f)).sort(); }

/** Tracked plus untracked, non-ignored files in the repo (relative paths). */
function repoFiles() {
  const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' });
  return [...new Set((git('ls-files') + git('ls-files', '--others', '--exclude-standard')).split('\n').filter(Boolean))].sort();
}

/** (d) For each file name, every copy must be byte-identical to the first. With fewer than minCopies copies the name fails. */
export function checkIdentical(root, files, names, minCopies) {
  const errors = [];
  for (const name of names) {
    const found = files.filter((f) => path.basename(f) === name).sort();
    if (found.length < minCopies) { errors.push(`expected at least ${minCopies} ${name} copies, found ${found.length}`); continue; }
    if (found.length < 2) continue;
    const [first, ...rest] = found;
    const base = fs.readFileSync(path.join(root, first));
    for (const f of rest) {
      if (!fs.readFileSync(path.join(root, f)).equals(base)) errors.push(`${f} differs from ${first}: change the shared file once and cp it to every copy`);
    }
  }
  return errors;
}

/** Index just past the bracket that closes the one at `open`, skipping strings and comments. -1 when unbalanced. */
function matchingClose(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"') {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i++;
    } else if (c === '/' && text[i + 1] === '/' || c === '#') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i + 1;
  }
  return -1;
}

/** Blank out comments, keeping strings and line breaks, so a comment can't stand in for a callback. */
function stripComments(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i++;
      out += text.slice(start, i + 1);
    } else if (c === '/' && text[i + 1] === '/' || c === '#') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop - 1;
    } else out += c;
  }
  return out;
}

/** (e) Every register_rest_route( call needs a permission_callback that isn't __return_true. Reports file:line. */
export function checkRestRoutes(root, files) {
  const errors = [];
  for (const f of files) {
    const text = stripComments(fs.readFileSync(path.join(root, f), 'utf8'));
    for (const m of text.matchAll(/register_rest_route\s*\(/g)) {
      const open = m.index + m[0].length - 1;
      const line = text.slice(0, m.index).split('\n').length;
      const end = matchingClose(text, open);
      if (end < 0) { errors.push(`${f}:${line}: register_rest_route call is not closed`); continue; }
      const args = text.slice(open, end);
      // The key must be a quoted array key followed by =>, not just the word inside some string value.
      const cb = args.match(/['"]permission_callback['"]\s*=>\s*([^,\n)]*(?:\([^)]*\))?)/);
      if (!cb) errors.push(`${f}:${line}: register_rest_route has no permission_callback`);
      else if (/^['"]?__return_true\b/.test(cb[1].trim())) errors.push(`${f}:${line}: permission_callback is __return_true`);
    }
  }
  return errors;
}

// ---- tests ----
const content = loadContent();

test('credentials match each folder', () => assert.deepEqual(checkCreds(content, ROOT), []));
test('demo commands exist', () => assert.deepEqual(checkRuns(content, ROOT), []));
test('Exists means every place is built', () => assert.deepEqual(checkStatus(content, ROOT), []));

function tmpRepo() { return fs.mkdtempSync(path.join(os.tmpdir(), 'repo-checks-')); }
function put(root, rel, text) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}
const shared = { REPO_DIR: { script: 'cli/', node: 'server/' } };
const poss = (o) => ({ id: 'fx', repoDir: 'fx', places: ['script'], credBy: { script: ['key'] }, code: { script: 'fx/cli/fx.mjs' }, demo: [], status: 'Buildable', ...o });

test('checks catch planted faults', () => {
  const root = tmpRepo();
  try {
    put(root, 'fx/cli/fx.mjs', "const a = '--site-url'; // reindex\n");
    put(root, 'fx/cli/.env.example', 'AI_API_KEY=\nSECRET_TOKEN=\n');
    put(root, 'fx/README.md', '# fx\n');
    const bad = {
      shared,
      possibilities: [poss({
        places: ['script', 'node'],
        status: 'Exists',
        demo: [{ surface: 'term', runs: 'fx/cli/fx.mjs --site' }],
      })],
    };
    assert.match(checkRuns(bad, root).join('\n'), /fx.*frame 1.*--site/);
    assert.match(checkCreds(bad, root).join('\n'), /fx.*script.*SECRET_TOKEN/);
    assert.match(checkStatus(bad, root).join('\n'), /fx.*node/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a correct folder passes all three checks', () => {
  const root = tmpRepo();
  try {
    put(root, 'fx/cli/fx.mjs', "const a = '--site'; // index\n");
    put(root, 'fx/cli/.env.example', '# comment\n\nAI_API_KEY=\nSITE_URL=\n');
    put(root, 'fx/README.md', '# fx\n\n## Settings\n\n| Variable | Folder | What it is |\n|---|---|---|\n| `SITE_URL` | cli/ | the site |\n\n## Other\n');
    const good = { shared, possibilities: [poss({ status: 'Exists', demo: [{ runs: 'fx/cli/fx.mjs --site index' }] })] };
    assert.deepEqual(checkCreds(good, root), []);
    assert.deepEqual(checkRuns(good, root), []);
    assert.deepEqual(checkStatus(good, root), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('no key in credBy means no AI_API_KEY in the folder', () => {
  const root = tmpRepo();
  try {
    put(root, 'fx/cli/fx.mjs', 'process.env.AI_API_KEY\n');
    const c = { shared, possibilities: [poss({ credBy: { script: ['signin'] } })] };
    assert.match(checkCreds(c, root).join('\n'), /fx.*script.*AI_API_KEY/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('flags and subcommands match as whole tokens', () => {
  assert.equal(hasToken('const a = "--site-url"', '--site'), false);
  assert.equal(hasToken('const a = "--site"', '--site'), true);
  assert.equal(hasToken('function reindex() {}', 'index'), false);
  assert.equal(hasToken("case 'index':", 'index'), true);
});

test('Settings rows apply only to their own folder', () => {
  const root = tmpRepo();
  try {
    put(root, 'fx/README.md', '## Settings\n\n| Variable | Folder | What it is |\n|---|---|---|\n| `HANDOFF_FILE` | server/ | handoff |\n');
    put(root, 'fx/server/fx.mjs', '');
    put(root, 'fx/cli/fx.mjs', '');
    put(root, 'fx/cli/.env.example', 'AI_API_KEY=\n');
    put(root, 'fx/server/.env.example', 'AI_API_KEY=\nHANDOFF_FILE=\n');
    const c = { shared, possibilities: [poss({ places: ['script', 'node'], credBy: { script: ['key'], node: ['key'] }, code: { script: 'fx/cli/fx.mjs', node: 'fx/server/fx.mjs' } })] };
    assert.deepEqual(checkCreds(c, root), []);
    put(root, 'fx/cli/.env.example', 'AI_API_KEY=\nHANDOFF_FILE=\n');
    assert.match(checkCreds(c, root).join('\n'), /fx.*script.*HANDOFF_FILE/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('unknown places and unsafe runs paths are errors', () => {
  const root = tmpRepo();
  try {
    const c = { shared, possibilities: [poss({ code: { widget: 'fx/x' }, demo: [{ runs: '../x.mjs --a' }, { runs: '/abs/x.mjs' }] })] };
    assert.match(checkCreds(c, root).join('\n'), /fx.*widget/);
    const r = checkRuns(c, root);
    assert.equal(r.length, 2);
    assert.match(r[0], /fx.*frame 1.*\.\./);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('every wpengine.mjs copy is byte-identical (ADR 0003 Amendment 1, ADR 0004 Amendment 2 (d))', () => {
  assert.deepEqual(checkIdentical(ROOT, repoFiles(), ['wpengine.mjs'], 2), []);
});

// ---- ADR 0004 Amendment 3: wave 3 checks ----
const PHP_SHARED = ['wpengine-site.php', 'campaign-draft.php'];
const PHP_PLACES = /^[^/]+\/(wp-plugin|block-editor)\//;

test('the PHP shared copies pass in the repo, with fewer than two copies allowed', () => {
  const files = repoFiles();
  assert.deepEqual(checkIdentical(ROOT, files, PHP_SHARED, 0), []);
  assert.deepEqual(checkRestRoutes(ROOT, files.filter((f) => PHP_PLACES.test(f) && f.endsWith('.php'))), []);
});

test('PHP shared copies: one copy passes, identical copies pass, a differing copy fails naming both files', () => {
  const root = tmpRepo();
  try {
    put(root, 'a/wp-plugin/inc/wpengine-site.php', '<?php // one');
    assert.deepEqual(checkIdentical(root, listAll(root), PHP_SHARED, 0), [], 'one copy passes');
    put(root, 'b/block-editor/wpengine-site.php', '<?php // one');
    put(root, 'a/wp-plugin/campaign-draft.php', '<?php // c');
    assert.deepEqual(checkIdentical(root, listAll(root), PHP_SHARED, 0), []);
    put(root, 'b/block-editor/wpengine-site.php', '<?php // two');
    const errors = checkIdentical(root, listAll(root), PHP_SHARED, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /a\/wp-plugin\/inc\/wpengine-site\.php/);
    assert.match(errors[0], /b\/block-editor\/wpengine-site\.php/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('wpengine.mjs keeps its rule of at least two copies', () => {
  const root = tmpRepo();
  try {
    put(root, 'a/cli/wpengine.mjs', 'x');
    assert.match(checkIdentical(root, listAll(root), ['wpengine.mjs'], 2).join('\n'), /at least 2/);
    put(root, 'b/cli/wpengine.mjs', 'x');
    assert.deepEqual(checkIdentical(root, listAll(root), ['wpengine.mjs'], 2), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('REST routes: missing callback fails, __return_true fails, a named function passes', () => {
  const root = tmpRepo();
  const route = (args) => `<?php\nadd_action('rest_api_init', function () {\n  register_rest_route('x/v1', '/a', ${args});\n});\n`;
  try {
    put(root, 'x/wp-plugin/missing.php', route("array('methods' => 'GET', 'callback' => 'cb')"));
    put(root, 'x/wp-plugin/open.php', route("array('methods' => 'GET', 'callback' => 'cb', 'permission_callback' => '__return_true')"));
    put(root, 'x/wp-plugin/open2.php', route("array('callback' => 'cb', 'permission_callback' => __return_true())"));
    put(root, 'x/wp-plugin/ok.php', route("array('methods' => 'GET', 'callback' => 'cb', 'permission_callback' => 'x_can_edit')"));
    put(root, 'x/block-editor/ok2.php', route("array('callback' => fn() => 1, 'permission_callback' => array(self::class, 'can'))"));
    const files = listAll(root);
    const errors = checkRestRoutes(root, files);
    assert.equal(errors.length, 3, errors.join('\n'));
    assert.match(errors.join('\n'), /x\/wp-plugin\/missing\.php:3/);
    assert.match(errors.join('\n'), /x\/wp-plugin\/open\.php:3/);
    assert.match(errors.join('\n'), /x\/wp-plugin\/open2\.php:3/);
    assert.ok(!/ok2?\.php/.test(errors.join('\n')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('REST routes: a permission_callback in a later route, a comment or a string does not rescue an earlier one', () => {
  const root = tmpRepo();
  try {
    put(root, 'x/wp-plugin/a.php', "<?php\nregister_rest_route('x', '/a', array('callback' => 'cb', 'note' => 'permission_callback')); // permission_callback\nregister_rest_route('x', '/b', array('permission_callback' => 'ok'));\n");
    const errors = checkRestRoutes(root, listAll(root));
    assert.equal(errors.length, 1);
    assert.match(errors[0], /a\.php:2/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ---- ADR 0004 Amendment 4 (5): the root README lists no possibility as "not yet" ----
export function notYetRows(readme) {
  return readme.split('\n').filter((l) => l.trim().startsWith('|') && /not\s+yet/i.test(l)).map((l) => l.trim());
}
test('the root README possibilities table has no "not yet" row', () => {
  assert.deepEqual(notYetRows(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')), []);
});
test('the "not yet" check catches a planted row in any case and ignores prose', () => {
  assert.deepEqual(notYetRows('| `a/` | Not  yet |\n| `b/` | Exists |\nThis is not yet a table row.'), ['| `a/` | Not  yet |']);
});

// ---- ADR 0007 Amendment 3: plugin headers ----
const PLUGIN_MAINS = [
  { file: 'alt-text-sweep/wp-plugin/alt-text-sweep.php', requiresAtLeast: '6.9' },
  { file: 'recording-to-post/wp-plugin/recording-to-post.php', requiresAtLeast: '6.9' },
  { file: 'campaign-page/wp-plugin/campaign-page.php', requiresAtLeast: '7.1' },
  { file: 'campaign-page/block-editor/campaign-block.php', requiresAtLeast: '7.1' },
];
/** The first docblock's "Key: value" header lines as a map. */
function pluginHeader(text) {
  const block = text.slice(0, text.indexOf('*/'));
  const out = {};
  for (const m of block.matchAll(/^\s*\*?\s*([A-Za-z][A-Za-z ]*?):\s*(.+?)\s*$/gm)) out[m[1]] = m[2];
  return out;
}
test('plugin headers state WordPress and PHP minimums, MIT, no update source and one version', () => {
  const versions = new Set();
  for (const { file, requiresAtLeast } of PLUGIN_MAINS) {
    const h = pluginHeader(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    assert.ok(h['Plugin Name'], `${file}: Plugin Name`);
    assert.equal(h['Requires at least'], requiresAtLeast, `${file}: Requires at least`);
    assert.equal(h['Requires PHP'], '8.1', `${file}: Requires PHP`);
    assert.equal(h['License'], 'MIT', `${file}: License`);
    assert.equal(h['Update URI'], 'false', `${file}: Update URI`);
    for (const k of ['Author', 'Plugin URI', 'Author URI']) assert.equal(h[k], undefined, `${file}: no ${k}`);
    versions.add(h['Version']);
  }
  assert.equal(versions.size, 1, `one Version across the plugins, got ${[...versions].join(', ')}`);
});

// ---- ADR 0001 Amendment 6: getting started ----
/** The text under a heading, up to the next heading of the same or a higher level. Null when the heading is absent. */
function section(md, title) {
  const lines = md.split('\n');
  const start = lines.findIndex((l) => /^#{2,3} /.test(l) && l.replace(/^#+ /, '').trim() === title);
  if (start < 0) return null;
  const level = lines[start].match(/^#+/)[0].length;
  const end = lines.findIndex((l, i) => i > start && /^#+ /.test(l) && l.match(/^#+/)[0].length <= level);
  return { text: lines.slice(start, end < 0 ? undefined : end).join('\n'), at: md.indexOf(lines[start]) };
}

test('READMEs carry the getting-started steps (ADR 0001 Amendment 6)', () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  const node = [
    { readme: 'chatbot-tester/README.md', check: 'node --env-file=.env check.mjs', runs: ['node --env-file=.env chatbot-tester.mjs'] },
    { readme: 'content-gaps/README.md', check: 'node --env-file=.env check.mjs', runs: ['node --env-file=.env content-gaps.mjs', 'node --env-file=.env server.mjs'] },
    { readme: 'agency-brain/README.md', check: 'node --env-file=.env check.mjs', runs: ['node --env-file=.env agency-brain.mjs'] },
    { readme: 'slack-answers/README.md', check: 'node --env-file=.env check.mjs', runs: ['node --env-file=.env bot.mjs'] },
    { readme: 'alt-text-sweep/README.md', check: 'node check.mjs', runs: ['node alt-sweep.mjs --report'] },
  ];
  for (const { readme, check, runs } of node) {
    const md = read(readme);
    const s = section(md, 'Check your setup');
    assert.ok(s, `${readme}: no "Check your setup" section`);
    assert.ok(s.text.includes(check), `${readme}: the section doesn't show ${check}`);
    for (const run of runs) assert.ok(md.indexOf(run) > s.at, `${readme}: "Check your setup" must come before ${run}`);
  }
  // The copy step appears once per folder, so following the README never overwrites a filled-in .env.
  for (const { readme } of node.slice(0, 4)) {
    const copies = read(readme).split('cp .env.example .env').length - 1;
    const folders = readme.startsWith('content-gaps') ? 2 : 1; // content-gaps has two folders, cli and server
    assert.ok(copies <= folders, `${readme}: cp .env.example .env appears ${copies} times`);
  }
  // Code blocks in one section run in order, so only the first may cd from the repo root (final review).
  const gapsCheck = section(read('content-gaps/README.md'), 'Check your setup').text;
  assert.equal(gapsCheck.split('cd content-gaps/').length - 1, 1, 'content-gaps: a second cd from the repo root fails when pasted in order');
  const plugins = [
    { readme: 'alt-text-sweep/README.md', mains: ['alt-text-sweep/wp-plugin/alt-text-sweep.php'] },
    { readme: 'recording-to-post/README.md', mains: ['recording-to-post/wp-plugin/recording-to-post.php'] },
    { readme: 'campaign-page/README.md', mains: ['campaign-page/wp-plugin/campaign-page.php', 'campaign-page/block-editor/campaign-block.php'] },
  ];
  for (const { readme, mains } of plugins) {
    const s = section(read(readme), 'Before you start');
    assert.ok(s, `${readme}: no "Before you start" section`);
    assert.ok(s.text.includes('AI turned on'), `${readme}: "Before you start" doesn't say AI turned on`);
    for (const main of mains) {
      const h = pluginHeader(read(main));
      assert.ok(s.text.includes(`WordPress ${h['Requires at least']} or later`), `${readme}: missing WordPress ${h['Requires at least']}`);
      assert.ok(s.text.includes(`PHP ${h['Requires PHP']} or later`), `${readme}: missing PHP ${h['Requires PHP']}`);
    }
  }
  const root = read('README.md');
  assert.ok(root.split('\n').some((l) => l.startsWith('**Start here:**') && l.includes('](chatbot-tester/)')), 'root README: no Start here line linking chatbot-tester/');
  const rows = root.split('\n').filter((l) => l.startsWith('| '));
  const head = rows[0].split('|').map((c) => c.trim());
  const col = head.indexOf('Setup');
  assert.ok(col > 0, 'root README: the table has no Setup column');
  for (const row of rows.slice(1)) assert.ok(row.split('|')[col]?.trim(), `root README: empty Setup cell in ${row.slice(0, 40)}`);
});

// ---- ADR 0001 Amendment 8: WP Engine AI handoff and exit markers ----
function markedPlaces(c) {
  return withCode(c).flatMap((p) => Object.entries(p.code).map(([place, rel]) => ({ p, place, rel })));
}
function sourceFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'test' && e.name !== 'node_modules' && e.name !== 'vendor') out.push(...sourceFiles(f)); }
    else if (/\.(mjs|php|js)$/.test(e.name)) out.push(f);
  }
  return out;
}

test('every place with repo code has valid WP Engine AI handoff markers (ADR 0001 Amendment 8)', () => {
  const caps = Object.keys(content.shared.CAPS);
  const places = markedPlaces(content);
  assert.ok(places.length >= 10);
  const errors = places.flatMap(({ rel }) => validateHandoffs(readHandoffs(fs.readFileSync(path.join(ROOT, rel), 'utf8')), caps, rel));
  assert.deepEqual(errors, []);
});

test('each place folder has at least one exit marker, all matching its credential', () => {
  const errors = [];
  for (const { p, place } of markedPlaces(content)) {
    const dir = path.join(ROOT, p.repoDir, content.shared.REPO_DIR[place]);
    const exits = sourceFiles(dir).flatMap((f) => readExits(fs.readFileSync(f, 'utf8'), path.relative(ROOT, f)));
    const want = AUTH[p.credBy[place][0]];
    if (!exits.length) errors.push(`${p.id}/${place}: no exit marker in ${path.relative(ROOT, dir)}`);
    for (const e of exits) if (e.auth !== want) errors.push(`${e.file}:${e.line}: exit says "${e.auth}", ${p.id}/${place} uses "${want}"`);
  }
  assert.deepEqual(errors, []);
});

test('helper files carry no numbered handoff markers', () => {
  const helpers = ['wpengine.mjs', 'mcp.mjs', 'signin.mjs', 'slack.mjs', 'wpengine-site.php'];
  const files = sourceFiles(ROOT).filter((f) => helpers.includes(path.basename(f)));
  assert.ok(files.length >= 9);
  assert.deepEqual(files.filter((f) => readHandoffs(fs.readFileSync(f, 'utf8')).length).map((f) => path.relative(ROOT, f)), []);
});

// Final review: marker text claims no more than the code does.
test('the alt text handoff says the API gets the image and its title, not the page', () => {
  const [h] = readHandoffs(fs.readFileSync(path.join(ROOT, 'alt-text-sweep/wp-plugin/includes/queue.php'), 'utf8'));
  assert.match(h.text, /\btitle\b/);
  assert.doesNotMatch(h.text, /\bpage\b/);
});
test('the campaign image fallback handoff says when it runs', () => {
  for (const f of ['campaign-page/wp-plugin/campaign-draft.php', 'campaign-page/block-editor/campaign-draft.php']) {
    const h = readHandoffs(fs.readFileSync(path.join(ROOT, f), 'utf8')).find((x) => x.n === 3);
    assert.match(h.text, /alt text or recording plugin is (also )?active/, f);
  }
});
