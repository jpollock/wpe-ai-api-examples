#!/usr/bin/env node
// Builds one installable zip per WordPress plugin (ADR 0001 Amendment 5). Each zip holds the plugin folder under the
// name WordPress expects, without tests or dotfiles, so it can be uploaded at Plugins > Add New Plugin > Upload Plugin.
//   node scripts/plugin-zips.mjs [--out dist/plugins]
//   node scripts/plugin-zips.mjs --check-tag v0.1.0    exits 1 unless the tag is v + every plugin's Version
// Plain Node: entries are deflated with node:zlib and checked with a CRC-32 table below. No system zip.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

export const PLUGINS = [
  { slug: 'alt-text-sweep', dir: 'alt-text-sweep/wp-plugin', main: 'alt-text-sweep.php' },
  { slug: 'recording-to-post', dir: 'recording-to-post/wp-plugin', main: 'recording-to-post.php' },
  { slug: 'campaign-page', dir: 'campaign-page/wp-plugin', main: 'campaign-page.php' },
  { slug: 'campaign-page-block', dir: 'campaign-page/block-editor', main: 'campaign-block.php' },
];

/** Files under a plugin folder, as sorted relative paths with `/`, leaving out test/ folders and dotfiles. */
export function pluginFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'test') walk(p); }
      else if (e.isFile()) out.push(relative(dir, p).split(sep).join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

/** The one Version shared by every plugin header. Throws when they differ. */
export function sharedVersion() {
  const versions = PLUGINS.map((p) => {
    const m = readFileSync(join(ROOT, p.dir, p.main), 'utf8').match(/^\s*\*\s*Version:\s*(\S+)\s*$/m);
    if (!m) throw new Error(`${p.dir}/${p.main} has no Version header`);
    return m[1];
  });
  if (new Set(versions).size !== 1) throw new Error(`plugin versions differ: ${versions.join(', ')}`);
  return versions[0];
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A zip archive of the entries, each deflated. Dates are fixed at 1980-01-01 so a rebuild gives the same bytes. */
export function buildZip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const packed = deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);        // version needed
    local.writeUInt16LE(0x0800, 6);    // UTF-8 names
    local.writeUInt16LE(8, 8);         // deflate
    local.writeUInt16LE(0, 10);        // time
    local.writeUInt16LE(0x21, 12);     // date: 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, packed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);      // made by
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + packed.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

function main(argv) {
  const arg = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
  const tag = arg('--check-tag');
  if (argv.includes('--check-tag')) {
    const version = sharedVersion();
    if (tag !== `v${version}`) {
      process.stderr.write(`Tag ${tag ?? '(none)'} doesn't match the plugins' Version ${version}: tag v${version}, or change the headers.\n`);
      process.exit(1);
    }
    return;
  }
  const out = arg('--out') ?? join(ROOT, 'dist/plugins');
  sharedVersion(); // refuse to build plugins whose versions disagree
  mkdirSync(out, { recursive: true });
  for (const p of PLUGINS) {
    const dir = join(ROOT, p.dir);
    const entries = pluginFiles(dir).map((f) => ({ name: `${p.slug}/${f}`, data: readFileSync(join(dir, f)) }));
    writeFileSync(join(out, `${p.slug}.zip`), buildZip(entries));
    process.stdout.write(`${p.slug}.zip  ${entries.length} files\n`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { main(process.argv.slice(2)); } catch (e) { process.stderr.write(`${e.message}\n`); process.exit(1); }
}
