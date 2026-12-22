import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SELF = 'test/guards.test.mjs';
// ADR 0004 quotes the banned phrase to define the rule, so that one file is exempt from that rule only.
const PHRASE_EXEMPT = 'docs/adr/0004-checks.md';

// ---- helpers (ADR 0004) ----
const HOST_ALLOW = new Set([
  'api.ai.wpengine.com', 'developers.wpengine.com', 'my.wpengine.com',
  'fonts.googleapis.com', 'fonts.gstatic.com', 'slack.com', 'api.slack.com', '127.0.0.1', 'localhost',
  // ADR 0004 Amendment 4: the reserved example domains. github.com and my.wpengine.com are narrowed below (Amendment 5).
  'example.com', 'example.net', 'example.org',
  // The public plugin directory, named in ADR 0001 Amendment 5 and ADR 0007 Amendment 3.
  'wordpress.org',
]);
// ADR 0004 Amendment 5, Decision 7: a github.com path must be this repo's; my.wpengine.com takes no path. A bare
// mention of either host, with no path, links nowhere and passes. The SSH form (`github.com:owner/repo`) counts as a path.
const PATH_RULES = {
  'github.com': (rest) => !/^[/:][A-Za-z0-9]/.test(rest) || /^[/:]jpollock\/wpe-ai-api-examples(?![A-Za-z0-9_-])/.test(rest),
  'my.wpengine.com': (rest) => !/^\/[A-Za-z0-9]/.test(rest),
};
// ADR 0004 Amendment 4: a bare word shaped like a hostname, ending in one of these TLDs. Amendment 5 adds TLDs, and
// skips a match followed by a dot and a letter, so file names like signin.test.mjs don't match. A match followed by
// `(` is a method call (`re.test(x)`), not a host.
const BARE_TLDS = ['com', 'net', 'org', 'io', 'dev', 'app', 'ai', 'co', 'cloud', 'site', 'info', 'us', 'uk', 'ca', 'au', 'de',
  'local', 'lan', 'internal', 'me', 'xyz', 'agency', 'shop', 'store', 'blog', 'online', 'tech', 'nz', 'ie', 'fr', 'nl', 'eu'];
// A match followed by one of these extensions is a file name (signin.test.mjs), not a host. Any other dot after a
// match, as in a country domain like realbrand.co.jp, still counts.
const FILE_EXT = ['mjs', 'cjs', 'js', 'ts', 'php', 'json', 'md', 'txt', 'html', 'css', 'yml', 'yaml', 'sh', 'py', 'lock', 'env', 'log', 'xml', 'svg', 'png', 'jpg'].join('|');
const BARE_HOST_RE = new RegExp(`(?<![A-Za-z0-9_.-])((?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\\.)+(?:${BARE_TLDS.join('|')}))(?![A-Za-z0-9_-]|\\.(?:${FILE_EXT})(?![A-Za-z0-9])|\\()`, 'gi');
// Amendment 5, Decision 2: an address may end a sentence, and 169.254/16 and 100.64/10 count too.
const PRIVATE_IP_RE = /(?<!\d|\d\.)(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?!\d|\.\d)/;
// ADR 0004 Amendment 4: the deny list as SHA-256 hashes of lower-cased words and adjacent word pairs. Amendment 5,
// Decision 3: only names that are already public stay here (the maintainer's first name and surname). ADR 0001,
// Amendment 4: no file is exempt, LICENSE included.
// Private names live in the untracked .deny.local and are matched as substrings.
const DENY = [
  { hash: '73ecb4b9d82c620a68d517119881d21eaaf808307da44ea47836893e551f9d51' },
  { hash: 'f52160b30de2b143cd6681c65939da0c9d164bcb00fcfa32870352fb99699cad' },
];
/** Lower-case, every run of other characters one space: how .deny.local entries and scanned text are compared. */
const norm = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ');
/** Entries of .deny.local, or null when the file isn't there (a contributor's machine, CI). */
export function readLocalDeny(file = ROOT + '.deny.local') {
  if (!existsSync(file)) return null;
  return readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    .map((l) => norm(l).trim()).filter(Boolean);
}
const LOCAL_DENY = readLocalDeny();
const BANNED = /project\s+key/i;
// ADR 0004 Amendment 3: one real WordPress function name matches the wpe_ key pattern. It is removed, whole and bounded
// like hasToken bounds a token, before the wpe_ pattern runs. Built at run time so this file holds no key-shaped literal.
const WPE_FN = ['wpe_auth_api_request', '_raw'].join('');
const WPE_FN_RE = new RegExp(`(?<![\\w-])${WPE_FN}(?![\\w-])`, 'g');

// ADR 0004 Amendment 5, Decision 6: more token shapes.
const MORE_SECRETS = [
  /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/, /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
];

const sha = (w) => createHash('sha256').update(w).digest('hex');

/** Hashes of every lower-cased word and adjacent word pair in the text. */
export function wordHashes(text) {
  const words = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const out = new Set();
  for (let i = 0; i < words.length; i++) {
    out.add(sha(words[i]));
    if (i + 1 < words.length) out.add(sha(words[i] + ' ' + words[i + 1]));
  }
  return out;
}

/** Is any deny entry (not exempt for this path) in the text, or any .deny.local entry as a substring? */
export function denyHit(text, path = '', deny = DENY, local = LOCAL_DENY) {
  if (local && local.length) {
    // A one-word entry matches inside a longer word (`<site>stg`); a two-word entry matches whole words only, so a
    // phrase can't run into the next word.
    const t = norm(text), padded = ` ${t} `;
    if (local.some((w) => (w.includes(' ') ? padded.includes(` ${w} `) : t.includes(w)))) return true;
  }
  const live = deny.filter((d) => !(d.exempt || []).includes(path));
  if (!live.length) return false;
  const hashes = wordHashes(text);
  return live.some((d) => hashes.has(d.hash));
}

// ADR 0004 Amendment 4: in code, a bare hostname is looked for in comments only. Property access such as
// `options.site` is shaped like a hostname. Amendment 5, Decision 4: string literals and HTML comments are searched
// too, since property access is never inside quotes.
const CODE_EXT = /\.(mjs|cjs|js|php)$/;
export function bareHostText(text, path = '') {
  if (!CODE_EXT.test(path)) return text;
  const parts = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|(?:^|\s)#[^\n]*|<!--[\s\S]*?-->|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
  // `${...}` inside a template literal is code, so property access there is dropped.
  // Quoted strings inside it are kept.
  const inner = (x) => ' ' + [...x.matchAll(/'[^'\n]*'|"[^"\n]*"/g)].map((q) => q[0]).join(' ') + ' ';
  return [...text.matchAll(parts)].map((m) => m[0].replace(/\$\{[^}]*\}/g, inner)).join('\n');
}

/** Scan text. Returns [{rule, path}]. Never returns the matched value. */
export function scan(text, path = '', deny = DENY, local = LOCAL_DENY) {
  const hits = [];
  const add = (rule) => hits.push({ rule, path });
  const name = basename(path);
  if (name === '.env' || (name.startsWith('.env.') && name !== '.env.example')) add('env-file');
  if (/wpe_[A-Za-z0-9_-]{20,}/.test(text.replace(WPE_FN_RE, '')) || /Bearer [A-Za-z0-9._-]{30,}/.test(text)
    || /xox[abposre]-[A-Za-z0-9-]{10,}/.test(text) || /xapp-[A-Za-z0-9-]{10,}/.test(text)
    || MORE_SECRETS.some((re) => re.test(text))) add('secret');
  if (path !== PHRASE_EXEMPT && BANNED.test(text)) add('banned-phrase');
  if (name !== 'package-lock.json') {
    const allowed = ([h, rest]) => {
      const host = h.toLowerCase().replace(/\.+$/, '');
      if (PATH_RULES[host]) return PATH_RULES[host](rest);
      return HOST_ALLOW.has(host) || host.endsWith('.example');
    };
    const after = (src, m) => src.slice(m.index + m[0].length, m.index + m[0].length + 60);
    const bare = bareHostText(text, path);
    const hosts = [...text.matchAll(/https?:\/\/([A-Za-z0-9.-]+)(?::\d+)?/g)].map((m) => [m[1], after(text, m)])
      .concat([...bare.matchAll(BARE_HOST_RE)].map((m) => [m[1], after(bare, m)]));
    if (hosts.some((h) => !allowed(h))) add('host');
  }
  if (PRIVATE_IP_RE.test(text)) add('private-ip');
  if (denyHit(text, path, deny, local)) add('deny-list');
  return hits;
}

function scannedFiles() {
  let out;
  try {
    const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' });
    out = git('ls-files') + git('ls-files', '--others', '--exclude-standard');
  } catch {
    throw new Error('guards need a git checkout: run them inside the ai-api-examples repository');
  }
  return [...new Set(out.split('\n').filter(Boolean))].filter((p) => p !== SELF);
}

function scanRepo(rule) {
  const found = [];
  for (const p of scannedFiles()) {
    let text;
    try { text = readFileSync(ROOT + p, 'utf8'); } catch { continue; }
    for (const h of scan(text, p)) if (h.rule === rule) found.push(`${h.path} (${h.rule})`);
  }
  return found;
}

// ---- tests ----
test('no .env files are tracked', () => assert.deepEqual(scanRepo('env-file'), []));
test('no API keys or bearer tokens', () => assert.deepEqual(scanRepo('secret'), []));
test('no banned phrase', () => assert.deepEqual(scanRepo('banned-phrase'), []));
test('no hosts outside the allowlist', () => assert.deepEqual(scanRepo('host'), []));
test('no real site names', () => assert.deepEqual(scanRepo('deny-list'), []));

test('guard catches a planted key', () => {
  const hits = scan('wpe_' + 'a'.repeat(24), 'x.txt');
  assert.deepEqual(hits, [{ rule: 'secret', path: 'x.txt' }]);
});
test('guard catches a planted key with underscores after the prefix', () => {
  const hits = scan('wpe_' + 'abc_' + 'd'.repeat(24), 'x.txt');
  assert.deepEqual(hits, [{ rule: 'secret', path: 'x.txt' }]);
});

test('guard catches planted Slack tokens, built at run time', () => {
  for (const prefix of ['xoxa', 'xoxb', 'xoxp', 'xoxo', 'xoxr', 'xapp']) {
    assert.deepEqual(scan(prefix + '-' + '1a2b3c4d5e-'.repeat(2), 'x.txt'), [{ rule: 'secret', path: 'x.txt' }], prefix);
  }
  assert.deepEqual(scan('xoxb-short', 'x.txt'), [], 'too short to be a token');
});
test('guard allows the Slack hosts and no other Slack host', () => {
  assert.deepEqual(scan('https://slack.com/apps and https://api.slack.com/apis/socket-mode', 'a.md'), []);
  assert.equal(scan('https://evil.slack.com/x', 'a.md')[0].rule, 'host');
  assert.equal(scan('https://wss-primary.slack.com/link', 'a.md')[0].rule, 'host');
});
test('guard catches a planted bearer token', () => {
  assert.equal(scan('Authorization: Bearer ' + 'a'.repeat(32)).length, 1);
});
test('guard catches a planted .env file but allows .env.example', () => {
  assert.equal(scan('A=1', 'cli/.env')[0].rule, 'env-file');
  assert.deepEqual(scan('A=1', 'cli/.env.example'), []);
});
test('guard catches the banned phrase in any case', () => {
  assert.equal(scan(['Project', ' ', 'KEY'].join(''), 'a.md')[0].rule, 'banned-phrase');
});
test('guard catches a host outside the allowlist, allows .example and the allowlist', () => {
  assert.equal(scan('see https://evil.test/x', 'a.md')[0].rule, 'host');
  assert.deepEqual(scan('https://summitderm.example/ http://localhost:4400 https://api.ai.wpengine.com/v1', 'a.md'), []);
});
test('guard catches the banned phrase with extra whitespace', () => {
  assert.equal(scan(['project', '  ', 'key'].join(''), 'a.md')[0].rule, 'banned-phrase');
});
test('host extraction handles markdown, trailing dots and ports', () => {
  assert.deepEqual(scan('use `https://api.ai.wpengine.com` here', 'a.md'), []);
  assert.deepEqual(scan('see https://api.ai.wpengine.com.', 'a.md'), []);
  assert.deepEqual(scan('run http://127.0.0.1:4400', 'a.md'), []);
  assert.equal(scan('use `https://evil.test` here', 'a.md')[0].rule, 'host');
});
test('registry URLs in a package-lock.json pass the host rule', () => {
  const t = '"resolved": "https://registry.npmjs.org/x/-/x-1.0.0.tgz"';
  assert.deepEqual(scan(t, 'gallery/package-lock.json'), []);
  assert.equal(scan(t, 'gallery/package.json')[0].rule, 'host');
});
test('a planted key in a package-lock.json still fails the secret rule', () => {
  assert.deepEqual(scan('wpe_' + 'a'.repeat(24), 'gallery/package-lock.json'), [{ rule: 'secret', path: 'gallery/package-lock.json' }]);
});
// ---- ADR 0004 Amendment 4 ----
// A planted word for the deny list, hashed at run time, so no real name is needed to test the rule.
const PLANT = [{ hash: sha('plantedname') }, { hash: sha('two words') }, { hash: sha('heldname'), exempt: ['LICENSE'] }];
test('the deny list matches a word and a word pair in any case and spacing, and reports no value', () => {
  assert.deepEqual(scan('site PlantedName here', 'a.md', PLANT), [{ rule: 'deny-list', path: 'a.md' }]);
  assert.deepEqual(scan('the plantedname.example host', 'a.md', PLANT).map((h) => h.rule), ['deny-list']);
  assert.equal(scan('Two  Words', 'a.md', PLANT)[0].rule, 'deny-list');
  assert.equal(scan('two-words', 'a.md', PLANT)[0].rule, 'deny-list');
  assert.deepEqual(scan('twowords and plantednames', 'a.md', PLANT), [], 'a different word is not a hit');
  assert.ok(!JSON.stringify(scan('plantedname', 'a.md', PLANT)).includes('plantedname'));
});
test('an exempt entry passes only in its exempt file', () => {
  assert.deepEqual(scan('Copyright 2026 Heldname', 'LICENSE', PLANT), []);
  assert.equal(scan('Copyright 2026 Heldname', 'README.md', PLANT)[0].rule, 'deny-list');
  assert.equal(scan('plantedname', 'LICENSE', PLANT)[0].rule, 'deny-list', 'other entries still apply in LICENSE');
});
test('the public deny list holds hashes only: two entries, no file exempt (ADR 0001 Amendment 4)', () => {
  assert.equal(DENY.length, 2);
  assert.ok(DENY.every((d) => /^[0-9a-f]{64}$/.test(d.hash)));
  assert.ok(DENY.every((d) => !d.exempt));
});
test('a bare hostname outside the allowlist fails; allowed and reserved hosts, and file names, pass', () => {
  assert.equal(scan('the site is shop.realbrand.com today', 'a.md')[0].rule, 'host');
  assert.equal(scan('see realbrand.io', 'a.md')[0].rule, 'host');
  assert.equal(scan('mail me at someone@realbrand.co', 'a.md')[0].rule, 'host');
  assert.deepEqual(scan('api.ai.wpengine.com, github.com/jpollock/wpe-ai-api-examples, example.com, summitderm.example', 'a.md'), []);
  assert.deepEqual(scan('wpengine.mjs package.json README.md process.env res.status', 'a.md'), []);
  assert.deepEqual(scan('"resolved": "realbrand.com"', 'gallery/package-lock.json'), [], 'package-lock.json stays skipped');
});
test('in code, a bare hostname counts in comments only, and a URL counts anywhere', () => {
  assert.deepEqual(scan('const k = process.env.AI_API_KEY; if (options.site) log.info(x);', 'x.mjs'), []);
  assert.equal(scan('// the old host was shop.realbrand.com', 'x.mjs')[0].rule, 'host');
  assert.equal(scan('/* see realbrand.io */ const a = 1;', 'x.js')[0].rule, 'host');
  assert.equal(scan(' * Docs at realbrand.io', 'x.php').length, 0, 'a docblock line without // or /* is code-shaped text');
  assert.equal(scan('/**\n * Docs at realbrand.io\n */', 'x.php')[0].rule, 'host');
  assert.equal(scan('# realbrand.io', 'x.php')[0].rule, 'host');
  assert.equal(scan("fetch('https://shop.realbrand.com/x')", 'x.mjs')[0].rule, 'host');
  assert.equal(scan('options.site', 'notes.md')[0].rule, 'host', 'prose is scanned whole');
  assert.deepEqual(scan('set `process.env.AI_API_KEY` first', 'notes.md'), [], 'an underscore after the last label means it is not a hostname');
});
test('a private address fails; loopback and version-like numbers pass', () => {
  for (const ip of ['10.1.2.3', '172.16.0.9', '172.31.255.1', '192.168.1.20']) {
    assert.deepEqual(scan(`ssh://git@${ip}:2222/x`, 'a.md').map((h) => h.rule), ['private-ip'], ip);
  }
  assert.deepEqual(scan('http://127.0.0.1:4400 172.32.0.1 node 22.1.0', 'a.md'), []);
});
test('no private addresses', () => assert.deepEqual(scanRepo('private-ip'), []));

const gitOut = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' }).trim();
const lines = (t) => t.split('\n').filter(Boolean);

/**
 * True when a commit reads like the public snapshot but can't serve as its root: the subject isn't exactly
 * `Public snapshot`, or the commit has a parent (Amendment 5, Decision 8). Takes `<parents>\x00<subject>` lines;
 * a bare subject counts as a root.
 */
export function misnamedSnapshot(lines) {
  return lines.some((l) => {
    const [parents, subject] = l.includes('\x00') ? l.split('\x00') : ['', l];
    if (!/^\W*public\s+snapshot\W*$/i.test(subject)) return false;
    return subject !== 'Public snapshot' || parents.trim() !== '';
  });
}

/**
 * Commits to scan: the `Public snapshot` root and every commit after it, each once. In a shallow clone with no root
 * in sight, every commit present. Otherwise null (the private mirror has no root). Amendment 5, Decision 8.
 */
function publicCommits() {
  const root = lines(gitOut('rev-list', '--max-parents=0', 'HEAD')).find((r) => gitOut('log', '-1', '--format=%s', r) === 'Public snapshot');
  let ids;
  if (root) ids = [root, ...lines(gitOut('rev-list', '--ancestry-path', `${root}..HEAD`))];
  else if (gitOut('rev-parse', '--is-shallow-repository') === 'true') ids = lines(gitOut('rev-list', 'HEAD'));
  else return null;
  ids = [...new Set(ids)];
  return {
    messages: ids.map((id) => `${id}\x00${gitOut('log', '-1', '--format=%B', id)}`),
    identities: ids.map((id) => `${id}\x00${gitOut('log', '-1', '--format=%ae%n%ce', id)}\n${trailerEmails(gitOut('log', '-1', '--format=%B', id)).join('\n')}`),
  };
}

// Amendment 5, Decision 1: a Git trailer ending in an email in angle brackets (Co-Authored-By, Signed-off-by). Only
// the email is removed, so the rest of the line is still scanned; the email goes to the identity check.
const TRAILER_RE = /^([A-Za-z][A-Za-z0-9-]*: .*)<([^<>\s]+@[^<>\s]+)>\s*$/gm;
const trailerEmails = (body) => [...body.matchAll(TRAILER_RE)].map((m) => m[2]);

/** Scan commit messages with the secret, host, private-ip and deny-list rules. Returns ['<sha7> (<rule>)']. */
export function scanMessages(messages, deny = DENY, local = LOCAL_DENY) {
  const out = [];
  for (const m of messages) {
    const [id, body = ''] = m.split('\x00');
    for (const h of scan(body.replace(TRAILER_RE, '$1'), 'commit-message', deny, local)) {
      if (['secret', 'host', 'private-ip', 'deny-list'].includes(h.rule)) out.push(`${id.slice(0, 7)} (${h.rule})`);
    }
  }
  return out;
}

/** Author and committer emails against the private names (Amendment 5, Decision 8). Returns ['<sha7> (identity)']. */
export { trailerEmails };
// ADR 0004 Amendment 6: commits whose identity is already public and can't be removed. Full IDs only; each entry is
// agreed in an amendment line. The commit-message scan still runs on them.
export const IDENTITY_EXCEPTIONS = [
  { id: '445e61298eed41fb903fbc716f9d59d77ec3d530', reason: 'GitHub web merge of PR #2 used the primary email; already public', agreed: '2026-12-21' },
  { id: '3134e8c556f442d9e243c6cd579f7d48e814c03b', reason: 'GitHub web merge of PR #3 used the primary email; already public', agreed: '2026-12-22' },
];
export function scanIdentities(identities, local = LOCAL_DENY, exceptions = IDENTITY_EXCEPTIONS) {
  if (!local || !local.length) return [];
  const skip = new Set(exceptions.map((e) => e.id).filter((id) => /^[0-9a-f]{40}$/.test(id)));
  return identities.filter((m) => !skip.has(m.split('\x00')[0])).filter((m) => denyHit(m.split('\x00')[1] || '', 'identity', [], local)).map((m) => `${m.slice(0, 7)} (identity)`);
}

test('commit messages since the public snapshot are clean', (t) => {
  const c = publicCommits();
  if (!c) { t.skip('no public snapshot root'); return; }
  assert.deepEqual(scanMessages(c.messages), []);
});
test('author and committer emails since the public snapshot pass the private names', (t) => {
  const c = publicCommits();
  if (!c) { t.skip('no public snapshot root'); return; }
  if (!LOCAL_DENY) { t.skip('no .deny.local'); return; }
  assert.deepEqual(scanIdentities(c.identities), []);
});
test('no commit subject is a misnamed public snapshot', () => {
  assert.equal(misnamedSnapshot(lines(gitOut('log', '--format=%P%x00%s', 'HEAD'))), false, 'the snapshot must be an orphan commit named exactly `Public snapshot`');
});
test('the commit-message scan catches each rule and names the commit, not the value', () => {
  const msgs = [
    'aaaaaaa1\x00fix: plantedname wording',
    'bbbbbbb2\x00docs: see shop.realbrand.com',
    'ccccccc3\x00chore: mirror at 192.168.4.5',
    'ddddddd4\x00feat: add ' + 'wpe_' + 'q'.repeat(24),
    'eeeeeee5\x00feat: clean message',
  ];
  assert.deepEqual(scanMessages(msgs, PLANT), ['aaaaaaa (deny-list)', 'bbbbbbb (host)', 'ccccccc (private-ip)', 'ddddddd (secret)']);
});
test('guard failures name the rule and path, never the value', () => {
  const secret = 'wpe_' + 'b'.repeat(24);
  assert.ok(!JSON.stringify(scan(secret, 'x.txt')).includes(secret));
});

// ---- ADR 0004 Amendment 3: the one platform function name that matches the wpe_ pattern ----
// Built at run time so this file never holds a key-shaped literal.
const FN = ['wpe_auth_api_request', '_raw'].join('');
test('the platform function name passes the secret rule on its own', () => {
  assert.deepEqual(scan(`function ${FN}( $url ) {}\n$r = ${FN}($u);`, 'x.php'), []);
  assert.deepEqual(scan(`'${FN}'`, 'x.php'), []);
});
test('a key glued to the platform function name still fails', () => {
  const key = 'k'.repeat(24);
  assert.deepEqual(scan(FN + '-' + key, 'x.php'), [{ rule: 'secret', path: 'x.php' }]);
  assert.deepEqual(scan(FN + 'k'.repeat(24), 'x.php'), [{ rule: 'secret', path: 'x.php' }]);
  assert.deepEqual(scan(key + '-' + FN, 'x.php'), [{ rule: 'secret', path: 'x.php' }]);
});
test('an ordinary key still fails next to the platform function name', () => {
  assert.deepEqual(scan(FN + ' ' + 'wpe_' + 'z'.repeat(24), 'x.php'), [{ rule: 'secret', path: 'x.php' }]);
  assert.deepEqual(scan('wpe_' + 'z'.repeat(24), 'x.php'), [{ rule: 'secret', path: 'x.php' }]);
});

// ---- ADR 0004 Amendment 5 ----
const PLANT_LOCAL = ['plantsite', 'two plants'];
test('commit trailers with an email are dropped before the scan; the body is still scanned', () => {
  const msgs = [
    'aaaaaaa1\x00feat: x\n\nCo-Authored-By: Some Model <noreply@vendor-one.com>',
    'bbbbbbb2\x00fix: y\n\nSigned-off-by: A Person <someone@mailhost.net>\nCo-authored-by: B <1+b@users.noreply.github.com>',
    'ccccccc3\x00docs: see shop.realbrand.com\n\nSigned-off-by: A Person <someone@mailhost.net>',
  ];
  assert.deepEqual(scanMessages(msgs, PLANT, null), ['ccccccc (host)']);
});
test('a misnamed or non-root snapshot is caught; the exact orphan and others pass', () => {
  assert.equal(misnamedSnapshot(['Public Snapshot']), true);
  assert.equal(misnamedSnapshot(['public snapshot ']), true);
  assert.equal(misnamedSnapshot(['Public snapshot.']), true);
  assert.equal(misnamedSnapshot(['abc123\x00Public snapshot']), true, 'on top of other history');
  assert.equal(misnamedSnapshot(['\x00Public snapshot', 'abc\x00feat: x']), false);
});
test('a private address at the end of a sentence fails, and the new ranges count', () => {
  for (const t of ['The mirror is at 192.168.1.20.', 'node 10.0.0.1.', 'link 169.254.0.7', 'tailnet 100.101.2.3']) {
    assert.deepEqual(scan(t, 'a.md').map((h) => h.rule), ['private-ip'], t);
  }
  assert.deepEqual(scan('version 100.12.3.4 and 1.10.0.1.2', 'a.md'), []);
});
test('.deny.local entries match inside words, two-word entries match whole words, and nothing is reported by value', () => {
  assert.equal(scan('the plantsitestg install', 'a.md', [], PLANT_LOCAL)[0].rule, 'deny-list');
  assert.equal(scan('Two-Plants here', 'a.md', [], PLANT_LOCAL)[0].rule, 'deny-list');
  assert.deepEqual(scan('two plantsman', 'a.md', [], PLANT_LOCAL), [], 'a phrase does not run into the next word');
  assert.deepEqual(scan('plantsitestg', 'LICENSE', [], PLANT_LOCAL).map((h) => h.rule), ['deny-list'], 'no file is exempt');
  assert.ok(!JSON.stringify(scan('plantsite', 'a.md', [], PLANT_LOCAL)).includes('plantsite'));
  assert.deepEqual(scanIdentities(['abcdef01\x00me+plantsite@mailhost.net'], PLANT_LOCAL), ['abcdef0 (identity)']);
  assert.deepEqual(scanIdentities(['abcdef01\x00me@users.noreply.github.com'], PLANT_LOCAL), []);
});
// ---- ADR 0004 Amendment 6: known identity exceptions, by full commit ID only ----
test('a known identity exception skips only its own full commit ID', () => {
  const listed = 'a'.repeat(40), other = 'b'.repeat(40);
  const hit = (id) => `${id}\x00me+plantsite@mailhost.net`;
  const ex = [{ id: listed, reason: 'planted', agreed: '2026-12-21' }];
  assert.deepEqual(scanIdentities([hit(listed)], PLANT_LOCAL, ex), [], 'the listed commit passes');
  assert.deepEqual(scanIdentities([hit(other)], PLANT_LOCAL, ex), ['bbbbbbb (identity)'], 'any other commit still fails');
  assert.deepEqual(scanIdentities([hit('a'.repeat(7))], PLANT_LOCAL, [{ id: 'a'.repeat(7), reason: 'short', agreed: '2026-12-21' }]), ['aaaaaaa (identity)'], 'a short ID never matches');
});
test('the identity exception list holds full commit IDs with a reason and a date, and nothing else', () => {
  assert.ok(IDENTITY_EXCEPTIONS.length >= 1);
  for (const e of IDENTITY_EXCEPTIONS) {
    assert.deepEqual(Object.keys(e).sort(), ['agreed', 'id', 'reason']);
    assert.match(e.id, /^[0-9a-f]{40}$/);
    assert.match(e.agreed, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(!/@/.test(e.reason), 'no email in a reason');
  }
});
test('readLocalDeny reads entries, skips comments, and is null with no file', () => {
  const dir = execFileSync('mktemp', ['-d'], { encoding: 'utf8' }).trim();
  execFileSync('sh', ['-c', `printf '# note\\nPlantSite\\n\\nTwo  Plants\\n' > ${dir}/d`]);
  assert.deepEqual(readLocalDeny(`${dir}/d`), ['plantsite', 'two plants']);
  assert.equal(readLocalDeny(`${dir}/missing`), null);
});
test('in code, bare hosts in string literals and HTML comments fail; interpolation and method calls pass', () => {
  assert.equal(scan("const SITE = 'acme-dental.com';", 'x.mjs')[0].rule, 'host');
  assert.equal(scan("echo esc_html__( 'Visit acme-dental.com', 'x' );", 'x.php')[0].rule, 'host');
  assert.equal(scan('<!-- acme-dental.com -->', 'x.php')[0].rule, 'host');
  assert.deepEqual(scan('const m = `No run for ${current.site} yet`;', 'x.mjs'), []);
  assert.deepEqual(scan('if (/^x/i.test(s)) slack.call("auth.test");', 'x.mjs'), []);
});
test('the added TLDs count; file names with them do not', () => {
  for (const t of ['acme.local', 'acme.lan', 'acme.xyz', 'acme.agency']) assert.equal(scan(`see ${t} now`, 'a.md')[0].rule, 'host', t);
  assert.deepEqual(scan('signin.test.mjs and steps.test.php', 'a.md'), []);
});
test('the added secret shapes fail, built at run time', () => {
  const b = (n, c = 'a') => c.repeat(n);
  const shapes = [
    'eyJ' + b(10) + '.eyJ' + b(10) + '.' + b(10),
    '-----BEGIN ' + 'RSA PRIVATE KEY-----',
    'ghp' + '_' + b(36, 'A'),
    'github' + '_pat_' + b(30, 'B'),
    'AKIA' + b(16, 'Q'),
    'sk' + '-ant-' + b(24, 'c'),
    'xoxe' + '-' + '1a2b3c4d5e-'.repeat(2),
  ];
  for (const t of shapes) assert.deepEqual(scan(t, 'x.txt').map((h) => h.rule), ['secret'], t.slice(0, 8));
  assert.deepEqual(scan('task-runner and desk-lamp', 'x.txt'), []);
});
test('github.com paths must be this repo; my.wpengine.com takes no path; bare mentions pass', () => {
  assert.deepEqual(scan('git clone https://github.com/jpollock/wpe-ai-api-examples.git', 'a.md'), []);
  assert.deepEqual(scan('github.com/jpollock/wpe-ai-api-examples/issues', 'a.md'), []);
  assert.equal(scan('https://github.com/someorg/private-repo', 'a.md')[0].rule, 'host');
  assert.equal(scan('github.com/jpollock/wpe-ai-api-examples-private', 'a.md')[0].rule, 'host');
  assert.deepEqual(scan('the allowlist adds `github.com`; open https://my.wpengine.com', 'a.md'), []);
  assert.equal(scan('https://my.wpengine.com/installs/somename', 'a.md')[0].rule, 'host');
});
test('a trailer keeps its text in the scan and sends its email to the identity check (re-review R1)', () => {
  assert.deepEqual(scanMessages(['aaaaaaa1\x00x\n\nCo-Authored-By: see shop.realbrand.com <a@b.example>'], PLANT, null), ['aaaaaaa (host)']);
  assert.deepEqual(scanMessages(['aaaaaaa1\x00x\n\nCo-Authored-By: plantedname <a@b.example>'], PLANT, null), ['aaaaaaa (deny-list)']);
  assert.deepEqual(trailerEmails('x\n\nCo-authored-by: B <me+plantsite@mailhost.net>'), ['me+plantsite@mailhost.net']);
});
test('hosts under country domains count; a dot before a file extension does not (re-review R3)', () => {
  for (const t of ['clinic.com.br', 'acme.co.za', 'realbrand.com.mx', 'shop.realbrand.co.jp']) assert.equal(scan(`see ${t} now`, 'a.md')[0].rule, 'host', t);
  assert.deepEqual(scan('steps.test.php, signin.test.mjs, data.local.json', 'a.md'), []);
});
test('the SSH clone form counts as a github.com path (re-review R4)', () => {
  assert.equal(scan('git@github.com:someorg/private-repo.git', 'a.md')[0].rule, 'host');
  assert.deepEqual(scan('git@github.com:jpollock/wpe-ai-api-examples.git', 'a.md'), []);
});
test('quoted strings inside a template interpolation are still scanned (re-review N-a)', () => {
  assert.equal(scan("const u = `https://${opts.host || 'shop.realbrand.com'}/x`;", 'x.mjs')[0].rule, 'host');
});
test('a test file named without its extension passes, in a commit message too (Amendment 5, Decision 5 changed)', () => {
  assert.deepEqual(scan('fix flaky signin.test and mcp.test', 'a.md'), []);
  assert.deepEqual(scanMessages(['aaaaaaa1\x00Fix mcp.test flake (#14)'], PLANT, null), []);
  assert.equal(scan('see https://evil.test/x', 'a.md')[0].rule, 'host', 'a URL with a scheme is still checked');
});
