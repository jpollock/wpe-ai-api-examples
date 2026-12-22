import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { readHandoffs, readExits } from '../../scripts/handoffs.mjs';
import { PLUGINS } from '../../scripts/plugin-zips.mjs';

/**
 * For each place a possibility builds, return the code text to show.
 * A repo file wins; otherwise the illustrative text from the content file.
 */
export function inlineCode(possibility, repoRoot) {
  const code = possibility.code ?? {};
  const illustrative = possibility.illustrative ?? {};
  const places = [...new Set([...(possibility.places ?? []), ...Object.keys(code), ...Object.keys(illustrative)])];
  const out = {};
  for (const place of places) {
    if (code[place]) {
      out[place] = { text: readFileSync(join(repoRoot, code[place]), 'utf8'), illustrative: false, path: code[place] };
    } else if (illustrative[place] !== undefined) {
      out[place] = { text: illustrative[place], illustrative: true };
    }
  }
  return out;
}

/**
 * For each place whose folder is a plugin the release zips (ADR 0001 Amendment 5), the zip's name.
 * Worked out from the zip builder's list, so the page can't name a zip the release doesn't have.
 */
export function pluginZips(possibility, repoDirs, plugins = PLUGINS) {
  const out = {};
  for (const place of possibility.places ?? []) {
    const dir = `${possibility.repoDir}/${String(repoDirs[place] ?? '').replace(/\/$/, '')}`;
    const plugin = plugins.find((p) => p.dir === dir);
    if (plugin) out[place] = `${plugin.slug}.zip`;
  }
  return out;
}

/**
 * For each place whose folder has a check.mjs (ADR 0001 Amendment 7), the folder and the command to run there.
 * Found in the repo, like the zips, so the page follows when a check is added or removed. A folder with a
 * .env.example runs the check with --env-file=.env, as its README says.
 */
export function setupChecks(possibility, repoDirs, repoRoot) {
  const out = {};
  for (const place of possibility.places ?? []) {
    const folder = `${possibility.repoDir}/${String(repoDirs[place] ?? '').replace(/\/?$/, '/')}`;
    if (!existsSync(join(repoRoot, folder, 'check.mjs'))) continue;
    const env = existsSync(join(repoRoot, folder, '.env.example'));
    out[place] = { folder, command: env ? 'node --env-file=.env check.mjs' : 'node check.mjs', env };
  }
  return out;
}

/** The data the page embeds: shared lists plus each possibility with its code resolved. */
function sourceFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const f = join(dir, e.name);
    if (e.isDirectory()) { if (!['test', 'node_modules', 'vendor'].includes(e.name)) out.push(...sourceFiles(f)); }
    else if (/\.(mjs|php|js)$/.test(e.name)) out.push(f);
  }
  return out;
}

/**
 * Each place's route to WP Engine AI, from the code markers (ADR 0001 Amendment 8):
 * { [place]: null | { handoffs, exits, via, front, without, file, lines } }. Illustrative code gives null.
 */
export function connections(possibility, shared, repoRoot) {
  const out = {};
  for (const place of possibility.places ?? []) {
    const file = possibility.code?.[place];
    if (!file) { out[place] = null; continue; }
    const text = readFileSync(join(repoRoot, file), 'utf8');
    const handoffs = readHandoffs(text).sort((a, b) => a.n - b.n);
    const folder = join(repoRoot, possibility.repoDir, String(shared.REPO_DIR?.[place] ?? ''));
    const exits = sourceFiles(folder).flatMap((f) => readExits(readFileSync(f, 'utf8'), relative(repoRoot, f).split('\\').join('/')));
    const cred = (possibility.credBy?.[place] ?? [])[0];
    const caps = [...new Set(handoffs.map((h) => h.cap))];
    if (cred === 'site') caps.push('site');
    out[place] = {
      handoffs,
      exits,
      via: shared.ROUTE?.[cred] ?? [],
      front: shared.FRONT?.[place] ?? [],
      without: caps.map((cap) => ({ cap, text: shared.WITHOUT?.[cap] ?? '' })),
      file,
      lines: text.split('\n').length - (text.endsWith('\n') ? 1 : 0),
    };
  }
  return out;
}

export function toPageData(content, repoRoot) {
  return {
    shared: content.shared,
    possibilities: content.possibilities.map((p) => {
      const { illustrative: _illustrative, ...rest } = p;
      return { ...rest, code: inlineCode(p, repoRoot), zips: pluginZips(p, content.shared.REPO_DIR), checks: setupChecks(p, content.shared.REPO_DIR, repoRoot), connections: connections(p, content.shared, repoRoot) };
    }),
  };
}

/** JSON that is safe inside <script type="application/json">. */
export function embedJSON(data) {
  return JSON.stringify(data)
    .replace(/&/g, '\\u0026')
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
