// CLI tests (ADR 0006) with a fake MCP. Nothing reaches the network and no sign-in runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { McpToolError } from '../mcp.mjs';
import { SignInRequired } from '../signin.mjs';
import { main, openBrowser } from '../alt-sweep.mjs';

/**
 * A fake platform. `sites` maps a host to its behaviour:
 *   { missing, abilities, connect, queue, auditError, queueError, name }
 * `queue` is a function (callNumber) -> { queued, skipped, remaining } for queue-suggestions.
 */
function fake(sites, { pageSize = 100 } = {}) {
  const f = { calls: [], inFlight: 0, maxInFlight: 0, queueCalls: {}, delayMs: 0 };
  const list = Object.entries(sites).map(([host, s], i) => ({ host, id: `site_${i}`, account: 'acct_1', ...s }));
  const accounts = [...new Set(list.map((s) => s.account))];
  const byId = new Map(list.map((s) => [s.id, s]));
  const both = ['alt-text-sweep/audit', 'alt-text-sweep/queue-suggestions'];
  f.call = async (tool, args) => {
    f.calls.push({ tool, args });
    f.inFlight++; f.maxInFlight = Math.max(f.maxInFlight, f.inFlight);
    try {
      if (f.delayMs) await new Promise((r) => setTimeout(r, f.delayMs));
      if (tool === 'list_accounts') return { accounts: accounts.map((account_id) => ({ account_id })) };
      if (tool === 'list_account_sites') {
        const page = list.filter((s) => s.account === args.account_id).slice(args.offset, args.offset + pageSize);
        return { sites: page.map((s) => ({ site_id: s.id, site_url: `https://${s.host}`, display_name: s.name ?? s.host, status: 'active' })), pagination: { total: list.length } };
      }
      const s = byId.get(args.site_id);
      if (tool === 'list_site_abilities') {
        assert.equal(args.detail, 'compact');
        assert.equal(args.account_id, s.account, "the site tools carry the site's own account");
        if (s.https) throw new McpToolError(tool, 'site_requires_https', 'Turn on HTTPS for this site');
        if (s.connect) throw new McpToolError(tool, 'not_personally_connected', 'Connect your WordPress account', s.connect === true ? `https://${s.host}/wp-admin/connect` : s.connect);
        return { abilities: (s.abilities ?? both).map((name) => ({ name, label: name, category: 'x' })) };
      }
      assert.equal(tool, 'run_site_ability');
      assert.equal(args.account_id, s.account, "the site tools carry the site's own account");
      if (args.ability_name === 'alt-text-sweep/audit') {
        if (s.auditError) throw new McpToolError(tool, s.auditError, 'audit failed');
        return { total_images: 40, missing_alt: s.missing, examples: [], ...(s.pending === undefined ? {} : { pending: s.pending, skipped: s.skippedImages ?? 0 }) };
      }
      assert.equal(args.ability_name, 'alt-text-sweep/queue-suggestions');
      const n = (f.queueCalls[s.host] = (f.queueCalls[s.host] ?? 0) + 1);
      if (s.queueError?.(n)) throw new McpToolError(tool, 'run_failed', s.queueError(n));
      return (s.queue ?? defaultQueue(s.missing))(n, args.input);
    } finally { f.inFlight--; }
  };
  return f;
}

/** 5 per call until none are left. */
const defaultQueue = (missing) => (n) => {
  const queued = Math.min(5, Math.max(0, missing - 5 * (n - 1)));
  return { queued, skipped: [], remaining: Math.max(0, missing - 5 * n) };
};

async function run(argv, f, extra = {}) {
  const out = [], err = [];
  const code = await main(argv, { call: f.call, out: (s) => out.push(s), err: (s) => err.push(s), ...extra });
  return { code, out: out.join('\n'), err: err.join('\n'), lines: out };
}

// ---- --report ----

test('--report prints one line per site with N missing or 0 missing', async () => {
  const f = fake({ 'summitderm.example': { missing: 12 }, 'cedarvale.example': { missing: 0 } });
  const r = await run(['--report'], f);
  assert.equal(r.code, 0);
  assert.match(r.lines[0], /^summitderm\.example\s+12 missing$/);
  assert.match(r.lines[1], /^cedarvale\.example\s+0 missing$/);
  assert.equal(f.calls.some((c) => c.args.ability_name === 'alt-text-sweep/queue-suggestions'), false, 'a report never queues');
});

test('--report asks only for the audit, with limit 1, and never for a dry run', async () => {
  const f = fake({ 'summitderm.example': { missing: 3 } });
  await run(['--report'], f);
  const ran = f.calls.filter((c) => c.tool === 'run_site_ability');
  assert.deepEqual(ran.map((c) => c.args.ability_name), ['alt-text-sweep/audit']);
  assert.deepEqual(ran[0].args.input, { limit: 1 });
});

test('a site without the plugin prints plugin not installed, and the sweep goes on', async () => {
  const f = fake({ 'cedarvale.example': { abilities: ['core/get-site-info'] }, 'summitderm.example': { missing: 4 } });
  const r = await run(['--report'], f);
  assert.match(r.lines[0], /cedarvale\.example\s+plugin not installed \(install alt-text-sweep on this site\)/);
  assert.match(r.lines[1], /summitderm\.example\s+4 missing/);
  assert.equal(r.code, 0);
});

test('a site with only one of the two abilities counts as not installed', async () => {
  const f = fake({ 'cedarvale.example': { abilities: ['alt-text-sweep/audit'] } });
  assert.match((await run(['--report'], f)).out, /plugin not installed/);
});

test('ability_not_found from the platform also means plugin not installed, and only that code does', async () => {
  const gone = fake({ 'cedarvale.example': { missing: 0, auditError: 'ability_not_found' } });
  assert.match((await run(['--report'], gone)).out, /cedarvale\.example\s+plugin not installed \(install alt-text-sweep on this site\)/);
  const other = fake({ 'cedarvale.example': { missing: 0, auditError: 'run_failed' } });
  const r = await run(['--report'], other);
  assert.match(r.out, /cedarvale\.example\s+error: run_failed: audit failed/);
  assert.equal(/plugin not installed/.test(r.out), false);
  assert.equal(r.code, 1, 'an error on a site is a failure');
});

test('a not_personally_connected site prints its connect link and the closing line, and the sweep goes on', async () => {
  const f = fake({
    'alpineoutfitters.example': { connect: 'https://alpineoutfitters.example/wp-admin/connect?x=1' },
    'summitderm.example': { missing: 2 },
  });
  const r = await run(['--report'], f);
  assert.match(r.lines[0], /alpineoutfitters\.example\s+not connected: https:\/\/alpineoutfitters\.example\/wp-admin\/connect\?x=1/);
  assert.match(r.lines[1], /summitderm\.example\s+2 missing/);
  assert.match(r.out, /1 site not included: open their connect links to include them\./);
  assert.equal(r.code, 0, 'skipped sites are allowed');
});

test('no closing line when every site is connected', async () => {
  const r = await run(['--report'], fake({ 'summitderm.example': { missing: 2 } }));
  assert.equal(/connect links/.test(r.out), false);
});

test('sites are listed across pages', async () => {
  const f = fake({ 'a.example': { missing: 1 }, 'b.example': { missing: 2 }, 'c.example': { missing: 3 } }, { pageSize: 2 });
  const r = await run(['--report'], f);
  assert.deepEqual(r.lines.map((l) => l.split(/\s+/)[0]), ['a.example', 'b.example', 'c.example']);
});

test('a site from a second account carries that account id on every site call', async () => {
  const f = fake({ 'summitderm.example': { missing: 6 }, 'cedarvale.example': { missing: 3, account: 'acct_2' } });
  const r = await run(['--queue'], f);
  assert.equal(r.code, 0);
  const siteCalls = f.calls.filter((c) => c.tool !== 'list_accounts' && c.tool !== 'list_account_sites');
  assert.ok(siteCalls.length >= 6);
  for (const c of siteCalls) assert.equal(c.args.account_id, c.args.site_id === 'site_1' ? 'acct_2' : 'acct_1');
  assert.ok(siteCalls.some((c) => c.args.account_id === 'acct_2' && c.tool === 'run_site_ability'));
});

// ---- --queue ----

test('--queue loops queue-suggestions until remaining is 0 and prints N missing → queued for review', async () => {
  const f = fake({ 'summitderm.example': { missing: 12 } });
  const r = await run(['--queue'], f);
  assert.equal(r.code, 0);
  assert.match(r.lines[0], /summitderm\.example\s+12 missing → queued for review \(12 queued\)/);
  const queueCalls = f.calls.filter((c) => c.args.ability_name === 'alt-text-sweep/queue-suggestions');
  assert.equal(queueCalls.length, 3);
  for (const c of queueCalls) assert.deepEqual(c.args.input, { limit: 5, dry_run: false });
});

test('--queue makes no queue call for a site with nothing missing', async () => {
  const f = fake({ 'summitderm.example': { missing: 0 } });
  const r = await run(['--queue'], f);
  assert.match(r.lines[0], /0 missing$/);
  assert.equal(f.queueCalls['summitderm.example'], undefined);
});

test('rows skipped as not allowed repeat but do not keep the loop going: it stops at remaining 0', async () => {
  const notAllowed = [{ id: 7, reason: 'not allowed' }, { id: 8, reason: 'not allowed' }];
  const f = fake({ 'summitderm.example': { missing: 7, queue: (n) => (n === 1 ? { queued: 5, skipped: notAllowed, remaining: 0 } : { queued: 0, skipped: notAllowed, remaining: 0 }) } });
  const r = await run(['--queue'], f);
  assert.equal(f.queueCalls['summitderm.example'], 1);
  assert.match(r.out, /5 queued, 2 skipped/);
});

test('skipped rows that repeat on every call are counted once', async () => {
  const notAllowed = [{ id: 7, reason: 'not allowed' }];
  const f = fake({ 'summitderm.example': { missing: 11, queue: (n) => [{ queued: 5, skipped: notAllowed, remaining: 5 }, { queued: 5, skipped: notAllowed, remaining: 0 }][n - 1] } });
  assert.match((await run(['--queue'], f)).out, /10 queued, 1 skipped/);
});

test('the loop stops, and says why, when remaining does not fall between two calls', async () => {
  const f = fake({ 'summitderm.example': { missing: 9, queue: () => ({ queued: 0, skipped: [], remaining: 4 }) } });
  const r = await run(['--queue'], f);
  assert.equal(f.queueCalls['summitderm.example'], 2);
  assert.match(r.out, /summitderm\.example\s+9 missing → queued for review \(0 queued\); stopped: 4 still left after two calls/);
});

test('a batch that fails with nothing queued stops that site, prints the error on its line, and the sweep carries on', async () => {
  const f = fake({
    'cedarvale.example': { missing: 10, queueError: () => 'The platform refused the request' },
    'summitderm.example': { missing: 5 },
  });
  const r = await run(['--queue'], f);
  assert.equal(f.queueCalls['cedarvale.example'], 1, 'no loop on a failing batch');
  assert.match(r.lines[0], /cedarvale\.example\s+10 missing → 0 queued for review, then stopped: run_failed: The platform refused the request/);
  assert.match(r.lines[1], /summitderm\.example\s+5 missing → queued for review \(5 queued\)/);
  assert.equal(r.code, 1);
});

test('an error after some batches keeps the count already queued', async () => {
  const f = fake({ 'cedarvale.example': { missing: 15, queueError: (n) => (n === 2 ? 'timed out' : null) } });
  const r = await run(['--queue'], f);
  assert.match(r.out, /15 missing → 5 queued for review, then stopped: run_failed: timed out/);
});

test('--queue never calls the ability with dry_run true', async () => {
  const f = fake({ 'summitderm.example': { missing: 5 } });
  await run(['--queue'], f);
  assert.equal(f.calls.some((c) => c.args.input?.dry_run === true), false);
});

test('--queue on a not-connected site prints the link and queues nothing there', async () => {
  const f = fake({ 'alpineoutfitters.example': { connect: true }, 'summitderm.example': { missing: 1 } });
  const r = await run(['--queue'], f);
  assert.match(r.out, /alpineoutfitters\.example\s+not connected: https:\/\/alpineoutfitters\.example\/wp-admin\/connect/);
  assert.match(r.out, /open their connect links to include them/);
  assert.equal(f.queueCalls['alpineoutfitters.example'], undefined);
});

test('a timed-out call (ambiguous_outcome) is re-checked: the next answer decides, and the run exits 0', async () => {
  const ambiguous = () => new McpToolError('run_site_ability', 'ambiguous_outcome', 'ability execution outcome is uncertain; do not retry automatically');
  const f = fake({ 'summitderm.example': { missing: 4, queue: (n) => { if (n === 1) throw ambiguous(); return { queued: 0, skipped: [], remaining: 0 }; } } });
  const r = await run(['--queue'], f);
  assert.equal(r.code, 0);
  assert.equal(f.queueCalls['summitderm.example'], 2, 'it asks again after the timed-out call');
  assert.match(r.lines[0], /^summitderm\.example\s+4 missing → queued for review \(some calls timed out; re-checked\)$/);
  assert.equal(/0 queued/.test(r.out), false, 'a count after a timed-out call is unknown, so it is not printed');
});

test('after a timed-out call, remaining is trusted even if it has not fallen', async () => {
  const ambiguous = () => new McpToolError('run_site_ability', 'ambiguous_outcome', 'uncertain');
  const q = [{ queued: 5, skipped: [], remaining: 5 }, null, { queued: 5, skipped: [], remaining: 0 }];
  const f = fake({ 'summitderm.example': { missing: 10, queue: (n) => { if (!q[n - 1]) throw ambiguous(); return q[n - 1]; } } });
  const r = await run(['--queue'], f);
  assert.equal(r.code, 0);
  assert.equal(f.queueCalls['summitderm.example'], 3);
  assert.equal(/stopped/.test(r.out), false);
});

test('two timed-out calls in a row stop that site, are reported on its line, and the other sites carry on', async () => {
  const ambiguous = () => new McpToolError('run_site_ability', 'ambiguous_outcome', 'uncertain');
  const f = fake({
    'cedarvale.example': { missing: 8, queue: () => { throw ambiguous(); } },
    'summitderm.example': { missing: 5 },
  });
  const r = await run(['--queue'], f);
  assert.equal(f.queueCalls['cedarvale.example'], 2, 'two tries, no more');
  assert.match(r.lines[0], /^cedarvale\.example\s+8 missing → queued for review, then stopped: .*timed out twice in a row.*Media > Accessibility/);
  assert.match(r.lines[1], /summitderm\.example\s+5 missing → queued for review \(5 queued\)/);
  assert.equal(r.code, 1);
});

test('timed-out calls that alternate with answers that do not move remaining stop at a total cap', async () => {
  const f = fake({ 'cedarvale.example': { missing: 8, queue: (n) => {
    if (n > 30) return { queued: 0, skipped: [], remaining: 0 };   // a runaway loop ends here, and the assertion below fails
    if (n % 2 === 1) throw new McpToolError('run_site_ability', 'ambiguous_outcome', 'uncertain');
    return { queued: 0, skipped: [], remaining: 8 };
  } }, 'summitderm.example': { missing: 5 } });
  const r = await run(['--queue'], f);
  assert.ok(f.queueCalls['cedarvale.example'] <= 8, `stopped after a few calls, made ${f.queueCalls['cedarvale.example']}`);
  assert.match(r.lines[0], /cedarvale\.example\s+8 missing → queued for review, then stopped: .*timed out/);
  assert.match(r.lines[1], /summitderm\.example\s+5 missing → queued for review \(5 queued\)/);
  assert.equal(r.code, 1);
});

test('the audit counts pending and skipped images show on the report and the queue line', async () => {
  const f = fake({ 'summitderm.example': { missing: 5, pending: 4, skippedImages: 1, queue: () => ({ queued: 0, skipped: [], remaining: 0 }) } });
  const report = await run(['--report'], f);
  assert.match(report.lines[0], /^summitderm\.example\s+5 missing \(4 pending review, 1 skipped\)$/);
  const queue = await run(['--queue'], f);
  assert.match(queue.lines[0], /^summitderm\.example\s+5 missing \(4 pending review, 1 skipped\) → queued for review \(0 queued\)$/);
  const none = await run(['--report'], fake({ 'cedarvale.example': { missing: 0, pending: 0 } }));
  assert.match(none.lines[0], /^cedarvale\.example\s+0 missing \(0 pending review, 0 skipped\)$/);
});

test('a site that requires HTTPS is left out like an unconnected one: one line, counted, exit 0', async () => {
  const f = fake({ 'old.example': { https: true }, 'alpineoutfitters.example': { connect: true }, 'summitderm.example': { missing: 2 } });
  const r = await run(['--report'], f);
  assert.match(r.lines[0], /^old\.example\s+HTTPS must be turned on for this site$/);
  assert.match(r.out, /2 sites not included: /);
  assert.match(r.out, /turn on HTTPS/);
  assert.equal(r.code, 0);
  const only = await run(['--report'], fake({ 'old.example': { https: true }, 'summitderm.example': { missing: 2 } }));
  assert.match(only.out, /1 site not included: turn on HTTPS to include it\./);
  assert.equal(only.code, 0);
});

test('two registrations of one host get their display names as labels, and --site names them', async () => {
  const sites = {
    one: { host: 'clinic.example', name: 'https://clinic.example (aaa111)', missing: 1 },
    two: { host: 'clinic.example', name: 'http://clinic.example (bbb222)', missing: 2 },
    three: { host: 'other.example', name: 'Other', missing: 3 },
  };
  const r = await run(['--report'], fake(sites));
  assert.match(r.lines[0], /^https:\/\/clinic\.example \(aaa111\)\s+1 missing$/);
  assert.match(r.lines[1], /^http:\/\/clinic\.example \(bbb222\)\s+2 missing$/);
  assert.match(r.lines[2], /^other\.example\s+3 missing$/, 'a host that is not repeated keeps the host label');
  const pick = await run(['--report', '--site', 'clinic.example'], fake(sites));
  assert.equal(pick.code, 1);
  assert.match(pick.err, /matches 2 sites\. Use the display name instead: https:\/\/clinic\.example \(aaa111\), http:\/\/clinic\.example \(bbb222\)\./);
  const one = await run(['--report', '--site', 'https://clinic.example (aaa111)'], fake(sites));
  assert.equal(one.code, 0);
  assert.equal(one.lines.length, 1);
});

// ---- many sites ----

const many = (n, missing = 2) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`site${i + 1}.example`, { missing }]));

test('more than 5 sites stop unless --all is given, and nothing has been asked of a site', async () => {
  const f = fake(many(6));
  const r = await run(['--queue'], f);
  assert.equal(r.code, 1);
  assert.match(r.err, /6 sites.*--site <name>.*--all/);
  assert.equal(f.calls.some((c) => c.tool === 'run_site_ability' || c.tool === 'list_site_abilities'), false);
});

test('exactly 5 sites need no --all', async () => {
  const r = await run(['--report'], fake(many(5)));
  assert.equal(r.code, 0);
  assert.equal(r.lines.length, 5);
});

test('with --all, at most 4 sites run at a time', async () => {
  const f = fake(many(10));
  f.delayMs = 5;
  const r = await run(['--queue', '--all'], f);
  assert.equal(r.code, 0);
  assert.equal(r.lines.length, 10);
  assert.equal(f.maxInFlight, 4);
});

test('lines come out in listing order however the sites finish', async () => {
  const f = fake(many(8));
  const r = await run(['--report', '--all'], f);
  assert.deepEqual(r.lines.map((l) => l.split(/\s+/)[0]), Array.from({ length: 8 }, (_, i) => `site${i + 1}.example`));
});

test('--site picks one site by display name or host, even among more than 5', async () => {
  const sites = many(7);
  sites['site3.example'].name = 'Summit Dermatology';
  const byName = await run(['--queue', '--site', 'summit dermatology'], fake(sites));
  assert.equal(byName.lines.length, 1);
  assert.match(byName.lines[0], /^site3\.example/);
  const byHost = await run(['--report', '--site', 'site5.example'], fake(sites));
  assert.match(byHost.lines[0], /^site5\.example/);
  const byUrl = await run(['--report', '--site', 'https://site6.example/'], fake(sites));
  assert.match(byUrl.lines[0], /^site6\.example/);
});

test('--site with no match names the sites you have', async () => {
  const r = await run(['--report', '--site', 'nothing.example'], fake(many(2)));
  assert.equal(r.code, 1);
  assert.match(r.err, /No site matches "nothing\.example"\. Your sites: site1\.example, site2\.example/);
});

test('--site that matches two sites asks for the host', async () => {
  const sites = many(2);
  sites['site1.example'].name = sites['site2.example'].name = 'Clinic';
  const r = await run(['--report', '--site', 'Clinic'], fake(sites));
  assert.equal(r.code, 1);
  assert.match(r.err, /matches 2 sites\. Use the host/);
});

// ---- sign-in and exit codes ----

test('a needed sign-in exits 2 with the login line', async () => {
  const r = await run(['--report'], { call: async () => { throw new SignInRequired(); } });
  assert.equal(r.code, 2);
  assert.match(r.err, /Run: node alt-sweep\.mjs login/);
});

test('a refused token (HTTP 401) exits 2 too', async () => {
  const r = await run(['--report'], { call: async () => { throw new McpToolError('http', 'unauthorized', 'refused'); } });
  assert.equal(r.code, 2);
  assert.match(r.err, /Run: node alt-sweep\.mjs login/);
});

test('a sign-in that is refused part-way stops the sweep and exits 2', async () => {
  const f = fake(many(3));
  let n = 0;
  const call = async (tool, args) => { if (tool === 'run_site_ability' && ++n === 2) throw new SignInRequired(); return f.call(tool, args); };
  const r = await run(['--report'], { call });
  assert.equal(r.code, 2);
  assert.match(r.err, /Run: node alt-sweep\.mjs login/);
});

test('login and logout call the sign-in and report plainly', async () => {
  const a = await run(['login'], {}, { login: async () => ({ email: 'operator@agency.example' }) });
  assert.equal(a.code, 0);
  assert.match(a.out, /Signed in as operator@agency\.example/);
  let out = false;
  const b = await run(['logout'], {}, { logout: async () => { out = true; } });
  assert.equal(b.code, 0);
  assert.ok(out);
  assert.match(b.out, /Signed out/);
});

test('a login that fails is exit 1 with the message', async () => {
  const r = await run(['login'], {}, { login: async () => { throw new Error('sign-in timed out after 300 s'); } });
  assert.equal(r.code, 1);
  assert.match(r.err, /timed out/);
});

test('no command, two commands, an unknown command or an unknown flag print the usage and exit 1', async () => {
  for (const argv of [[], ['--report', '--queue'], ['sync'], ['--nope'], ['login', 'extra']]) {
    const r = await run(argv, fake({}));
    assert.equal(r.code, 1, argv.join(' '));
    assert.match(r.err, /Usage:/);
  }
  const lone = await run(['--site', 'x'], fake({}));
  assert.equal(lone.code, 1);
  assert.equal((await run(['--help'], fake({}))).code, 0);
});

// ---- the opener ----

test('the browser opener runs without a shell, with the URL as one argument; BROWSER overrides the platform opener', () => {
  const url = 'https://identity.example/authorize?a=1&b=2';
  const seen = [];
  const spawnImpl = (cmd, args, opts) => { seen.push({ cmd, args, opts }); return { on() {}, unref() {} }; };
  openBrowser(url, { spawnImpl, env: {}, platform: 'darwin' });
  openBrowser(url, { spawnImpl, env: {}, platform: 'linux' });
  openBrowser(url, { spawnImpl, env: { BROWSER: 'my browser; rm -rf x' }, platform: 'linux' });
  assert.deepEqual(seen.map((s) => [s.cmd, s.args]), [['open', [url]], ['xdg-open', [url]], ['my browser; rm -rf x', [url]]]);
  for (const s of seen) assert.equal(s.opts.shell, undefined);
});

// ---- the folder ----

test('the folder holds only the agreed files, and no API key is named anywhere in alt-text-sweep', () => {
  const cli = join(import.meta.dirname, '..');
  // check.mjs and its test: ADR 0001 Amendment 6.
  assert.deepEqual(readdirSync(cli).filter((f) => !f.startsWith('.')).sort(), ['alt-sweep.mjs', 'check.mjs', 'mcp.mjs', 'signin.mjs', 'test']);
  assert.deepEqual(readdirSync(join(cli, 'test')).sort(), ['alt-sweep.test.mjs', 'check.test.mjs', 'mcp.test.mjs', 'signin.test.mjs']);
  const key = ['AI_API', 'KEY'].join('_');
  const walk = (dir) => readdirSync(dir).flatMap((e) => { const p = join(dir, e); return statSync(p).isDirectory() ? walk(p) : [p]; });
  const hits = walk(join(cli, '..')).filter((p) => readFileSync(p, 'utf8').includes(key));
  assert.deepEqual(hits, []);
});
