// ADR 0001 Amendment 5: one installable zip per plugin, with the plugin folder at the top and no tests inside.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { PLUGINS, pluginFiles, sharedVersion } from '../scripts/plugin-zips.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(ROOT, 'scripts/plugin-zips.mjs');

/** Read a zip from its central directory: { name: Buffer } for every entry. */
function readZip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, 'end of central directory record');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, 'central directory header');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    assert.equal(buf.readUInt32LE(local), 0x04034b50, `local header for ${name}`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    out[name] = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const OUT = mkdtempSync(join(tmpdir(), 'plugin-zips-'));
execFileSync(process.execPath, [SCRIPT, '--out', OUT], { cwd: ROOT });
const zips = Object.fromEntries(PLUGINS.map((p) => [p.slug, readZip(readFileSync(join(OUT, `${p.slug}.zip`)))]));

test('four zips, one per plugin, named for its folder', () => {
  assert.deepEqual(PLUGINS.map((p) => p.slug), ['alt-text-sweep', 'recording-to-post', 'campaign-page', 'campaign-page-block']);
});

test('every entry sits under the plugin folder, and the main file is there', () => {
  for (const p of PLUGINS) {
    const names = Object.keys(zips[p.slug]);
    assert.ok(names.length > 0, p.slug);
    for (const n of names) assert.ok(n.startsWith(`${p.slug}/`), `${p.slug}: ${n}`);
    assert.ok(zips[p.slug][`${p.slug}/${p.main}`], `${p.slug}: ${p.main}`);
  }
});

test('entries are byte-identical to the source, with no tests and no dotfiles', () => {
  for (const p of PLUGINS) {
    const files = pluginFiles(join(ROOT, p.dir));
    assert.deepEqual(Object.keys(zips[p.slug]).sort(), files.map((f) => `${p.slug}/${f}`).sort(), p.slug);
    for (const f of files) {
      assert.ok(!f.split('/').includes('test'), `${p.slug}: ${f}`);
      assert.ok(!f.split('/').some((part) => part.startsWith('.')), `${p.slug}: ${f}`);
      assert.ok(zips[p.slug][`${p.slug}/${f}`].equals(readFileSync(join(ROOT, p.dir, f))), `${p.slug}: ${f}`);
    }
  }
});

test('the shared PHP files are identical across the zips that carry them (ADR 0007 Amendment 1)', () => {
  const site = (s) => zips[s][`${s}/includes/wpengine-site.php`];
  assert.ok(site('alt-text-sweep').equals(site('recording-to-post')));
  const draft = (s) => zips[s][`${s}/campaign-draft.php`];
  assert.ok(draft('campaign-page').equals(draft('campaign-page-block')));
});

test('--check-tag passes for v plus the shared version and fails naming both otherwise', () => {
  const v = sharedVersion();
  assert.match(v, /^\d+\.\d+\.\d+$/);
  const ok = spawnSync(process.execPath, [SCRIPT, '--check-tag', `v${v}`], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  const bad = spawnSync(process.execPath, [SCRIPT, '--check-tag', 'v9.9.9'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /v9\.9\.9/);
  assert.match(bad.stderr, new RegExp(v.replace(/\./g, '\\.')));
});
