import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// ADR 0004, Amendment 3: run every plugin's PHP tests and lint every plugin PHP file.
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const PLUGIN_DIRS = ['wp-plugin', 'block-editor'];

/** Every file under dir, skipping node_modules, .git and vendor. */
function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'vendor'].includes(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

// Folders matching <root>/<example>/wp-plugin and <root>/<example>/block-editor.
function pluginFolders(root) {
  const out = [];
  for (const ex of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ex.isDirectory() || ex.name.startsWith('.') || ex.name === 'node_modules') continue;
    for (const d of PLUGIN_DIRS) {
      const full = path.join(root, ex.name, d);
      if (fs.existsSync(full) && fs.statSync(full).isDirectory()) out.push(full);
    }
  }
  return out;
}

// Relative paths of every wp-plugin/test/run.php and block-editor/test/run.php.
export function findPhpTests(root) {
  return pluginFolders(root).map((f) => path.join(f, 'test', 'run.php')).filter((f) => fs.existsSync(f))
    .map((f) => path.relative(root, f)).sort();
}

// Relative paths of every .php file under wp-plugin/ and block-editor/.
export function findPhpFiles(root) {
  return pluginFolders(root).flatMap(walk).filter((f) => f.endsWith('.php')).map((f) => path.relative(root, f)).sort();
}

/** The longest any one php process may run before it is killed and reported. */
export const PHP_TIMEOUT_MS = 60_000;

function timedOut(r, what, timeoutMs) {
  return r.error?.code === 'ETIMEDOUT' ? `${what} timed out after ${timeoutMs / 1000} s` : null;
}

/** Runs each test file and lint each php file. Returns error strings (empty means pass). */
export function runPhp(root, { tests = findPhpTests(root), files = findPhpFiles(root), php = 'php', timeoutMs = PHP_TIMEOUT_MS } = {}) {
  const errors = [];
  for (const t of tests) {
    const r = spawnSync(php, [t], { cwd: root, encoding: 'utf8', timeout: timeoutMs });
    const hung = timedOut(r, t, timeoutMs);
    if (hung) errors.push(hung);
    else if (r.status !== 0) errors.push(`${t} failed (exit ${r.status ?? r.error?.code}):\n${(r.stdout ?? '') + (r.stderr ?? '')}`);
  }
  for (const f of files) {
    const r = spawnSync(php, ['-l', f], { cwd: root, encoding: 'utf8', timeout: timeoutMs });
    const hung = timedOut(r, `${f} syntax check`, timeoutMs);
    if (hung) errors.push(hung);
    else if (r.status !== 0) errors.push(`${f} has a syntax error:\n${(r.stdout ?? '') + (r.stderr ?? '')}`);
  }
  return errors;
}

const hasPhp = spawnSync('php', ['-v']).status === 0;
const SKIP = hasPhp ? false : 'php not found';

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'php-test-')); }
function put(root, rel, text) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

test('plugin PHP tests and syntax checks pass in the repo', { skip: SKIP }, () => {
  assert.deepEqual(runPhp(ROOT), []);
});

test('a hanging php test fails clearly when the timeout is hit (M-1)', { skip: SKIP }, () => {
  const root = tmpRoot();
  try {
    put(root, 'x/wp-plugin/test/run.php', '<?php sleep( 5 );');
    const started = Date.now();
    const errors = runPhp(root, { files: [], timeoutMs: 300 });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /x\/wp-plugin\/test\/run\.php timed out after 0\.3 s/);
    assert.ok(Date.now() - started < 4000, 'did not wait for the script to finish');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('with no plugin folders there is nothing to run, and that passes', () => {
  const root = tmpRoot();
  try {
    put(root, 'x/cli/x.mjs', '');
    assert.deepEqual(findPhpTests(root), []);
    assert.deepEqual(findPhpFiles(root), []);
    if (hasPhp) assert.deepEqual(runPhp(root), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('finds run.php under wp-plugin and block-editor, and every php file there', () => {
  const root = tmpRoot();
  try {
    put(root, 'a/wp-plugin/test/run.php', '<?php exit(0);');
    put(root, 'b/block-editor/test/run.php', '<?php exit(0);');
    put(root, 'b/block-editor/inc/x.php', '<?php');
    put(root, 'c/cli/test/run.php', '<?php exit(1);');
    put(root, 'a/wp-plugin/readme.txt', 'x');
    assert.deepEqual(findPhpTests(root), ['a/wp-plugin/test/run.php', 'b/block-editor/test/run.php']);
    assert.deepEqual(findPhpFiles(root), ['a/wp-plugin/test/run.php', 'b/block-editor/inc/x.php', 'b/block-editor/test/run.php']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a run.php that exits 1 fails, naming the file and showing its output', { skip: SKIP }, () => {
  const root = tmpRoot();
  try {
    put(root, 'x/wp-plugin/test/run.php', '<?php echo "boom-output"; exit(1);');
    const errors = runPhp(root);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /x\/wp-plugin\/test\/run\.php/);
    assert.match(errors[0], /boom-output/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a run.php that exits 0 passes', { skip: SKIP }, () => {
  const root = tmpRoot();
  try {
    put(root, 'x/wp-plugin/test/run.php', '<?php exit(0);');
    assert.deepEqual(runPhp(root), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('php -l catches a syntax error in a file the tests never load', { skip: SKIP }, () => {
  const root = tmpRoot();
  try {
    put(root, 'x/wp-plugin/test/run.php', '<?php exit(0);');
    put(root, 'x/wp-plugin/hooks.php', '<?php function (( {');
    const errors = runPhp(root);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /x\/wp-plugin\/hooks\.php/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('with php missing from PATH the suite skips with "php not found" and exits 0', { skip: process.env.PHP_TEST_CHILD ? 'child run' : false }, () => {
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=spec', SELF], {
    encoding: 'utf8',
    env: { PATH: '', PHP_TEST_CHILD: '1' },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /php not found/);
});
