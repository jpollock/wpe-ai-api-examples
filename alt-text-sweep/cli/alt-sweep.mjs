// Report missing alt text across the WordPress sites you can reach, and ask each site to queue suggestions
// for a person to review. You sign in with your own WP Engine account (MCP OAuth); each site makes its own
// suggestions through its alt-text-sweep plugin, and nothing is saved as alt text until someone approves it.
//
//   node alt-sweep.mjs login
//   node alt-sweep.mjs logout
//   node alt-sweep.mjs --report
//   node alt-sweep.mjs --queue [--site <name>] [--all]
//
// More than 5 sites need --all (or --site <name> for one). At most 4 sites run at a time.
// Exit codes: 0 done (skipped sites allowed), 1 any other failure, 2 sign-in needed (Run: node alt-sweep.mjs login).
//
// Lifted, not imported, from the unpublished wpe-ai-sample repository (wpe-ai-sample, commit ab1fea0): the browser opener
// and the exit codes of apps/cli/wpe-sample.ts. The sample is frozen.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { SignInRequired, login as signIn, logout as signOut } from './signin.mjs';
import { McpToolError, call as mcpCall } from './mcp.mjs';

const MAX_SITES_WITHOUT_ALL = 5;
const AT_A_TIME = 4;
const QUEUE_LIMIT = 5;                       // queue-suggestions takes 1 to 5 images per call
const AUDIT = 'alt-text-sweep/audit';
const QUEUE = 'alt-text-sweep/queue-suggestions';
const LOGIN_HINT = 'Run: node alt-sweep.mjs login';
const MAX_AMBIGUOUS_TOTAL = 4;               // and per site overall, so alternating timeouts can't loop for ever
const MAX_AMBIGUOUS_IN_A_ROW = 2;            // the platform answers ambiguous_outcome when an ability outlasts its wait

const USAGE = `Usage:
  node alt-sweep.mjs login                           Sign in with your WP Engine account (opens the browser)
  node alt-sweep.mjs logout                          Sign out
  node alt-sweep.mjs --report                        Count the images with no alt text on each site
  node alt-sweep.mjs --queue [--site <name>] [--all] Ask each site to queue suggestions for review
                                                     --site: one site, by display name or host
                                                     --all: more than ${MAX_SITES_WITHOUT_ALL} sites
`;

/** A failure with a message for the operator and an exit code (1 unless set). */
class UserError extends Error {
  constructor(message, exitCode = 1) { super(message); this.name = 'UserError'; this.exitCode = exitCode; }
}

/** The platform opener, run without a shell and with the URL as a single argument. BROWSER overrides it. */
export function openBrowser(url, { spawnImpl = spawn, env = process.env, platform = process.platform } = {}) {
  let cmd, args;
  if (env.BROWSER) [cmd, args] = [env.BROWSER, [url]];
  else if (platform === 'darwin') [cmd, args] = ['open', [url]];
  else if (platform === 'win32') [cmd, args] = ['cmd', ['/c', 'start', '', url.replace(/&/g, '^&')]];
  else [cmd, args] = ['xdg-open', [url]];
  const child = spawnImpl(cmd, args, { stdio: 'ignore', detached: true });
  child.on?.('error', () => { /* the URL is also on stderr */ });
  child.unref?.();
}

const needsSignIn = (e) => e instanceof SignInRequired || (e instanceof McpToolError && e.code === 'unauthorized');

// ---- listing ----------------------------------------------------------------------------------

const hostOf = (url) => { try { return new URL(url).host; } catch { return String(url); } };

/**
 * Every active site of every account the operator can see: { id, account, host, name, url, connection, requiresHttps }.
 * connection is the listing's wp_connection_status (absent when the person hasn't connected); check.mjs reports both.
 */
export async function listSites(call) {
  // WP Engine AI 1 [abilities]: lists every account and site your one sign-in reaches
  const accounts = await call('list_accounts', {});
  const ids = (Array.isArray(accounts?.accounts) ? accounts.accounts : []).map((a) => String(a?.account_id ?? a?.id ?? '')).filter(Boolean);
  const sites = [], seen = new Set(), warnings = [];
  for (const account of ids) {
    try {
      for (let offset = 0; ;) {
        const r = await call('list_account_sites', { account_id: account, limit: 100, offset });
        const page = Array.isArray(r?.sites) ? r.sites : null;
        if (!page) throw new McpToolError('list_account_sites', 'unexpected_response', 'list_account_sites returned no sites array');
        for (const s of page) {
          if (typeof s?.site_id !== 'string' || (s.status ?? 'active') !== 'active' || seen.has(s.site_id)) continue;
          seen.add(s.site_id);
          sites.push({
            id: s.site_id, account, host: hostOf(s.site_url ?? ''), name: typeof s.display_name === 'string' ? s.display_name : '',
            url: typeof s.site_url === 'string' ? s.site_url.replace(/\/+$/, '') : '', connection: s.wp_connection_status ?? null, requiresHttps: s.requires_https === true,
          });
        }
        offset += page.length;
        const total = Number(r?.pagination?.total);
        if (page.length === 0 || (Number.isFinite(total) ? offset >= total : page.length < 100)) break;
      }
    } catch (e) {
      if (needsSignIn(e)) throw e;
      warnings.push(`an account could not be fully listed: ${e.message}`);
    }
  }
  labelSites(sites);
  return { sites, warnings };
}

/** A site's line label is its host. When two registrations share a host, it is the display name instead. */
function labelSites(sites) {
  const perHost = new Map();
  for (const s of sites) perHost.set(s.host, (perHost.get(s.host) ?? 0) + 1);
  const labels = sites.map((s) => (perHost.get(s.host) > 1 && s.name ? s.name : s.host));
  const perLabel = new Map();
  for (const l of labels) perLabel.set(l, (perLabel.get(l) ?? 0) + 1);
  sites.forEach((s, i) => { s.label = perLabel.get(labels[i]) > 1 ? `${labels[i]} (${s.id})` : labels[i]; });
}

const norm = (s) => String(s).trim().toLowerCase();

export function pickSite(sites, wanted) {
  const w = norm(wanted).replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const hits = sites.filter((s) => norm(s.name) === norm(wanted) || norm(s.host) === w);
  if (hits.length === 1) return hits;
  if (hits.length > 1) {
    const sameHost = new Set(hits.map((s) => s.host)).size < hits.length;
    throw new UserError(`"${wanted}" matches ${hits.length} sites. Use the ${sameHost ? 'display name' : 'host'} instead: ${hits.map((s) => (sameHost ? s.label : s.host)).join(', ')}.`);
  }
  throw new UserError(`No site matches "${wanted}". Your sites: ${sites.map((s) => s.label).join(', ') || '(none)'}.`);
}

// ---- per site ---------------------------------------------------------------------------------

/** What an ability returned: the body itself, or the object inside a result or output wrapper. */
function abilityOutput(body, key) {
  for (const candidate of [body, body?.result, body?.output]) {
    if (candidate && typeof candidate === 'object' && key in candidate) return candidate;
  }
  throw new McpToolError('run_site_ability', 'unexpected_response', `the ability's answer had no ${key}`);
}

const runAbility = (call, site, name, input) => call('run_site_ability', { site_id: site.id, account_id: site.account, ability_name: name, input });

/** Does the site list both abilities? Throws McpToolError (not_personally_connected, and so on) from the listing. */
async function hasPlugin(call, site) {
  // WP Engine AI 2 [abilities]: checks the alt text plugin's actions are on the site
  const r = await call('list_site_abilities', { site_id: site.id, account_id: site.account, detail: 'compact' });
  const names = new Set((Array.isArray(r?.abilities) ? r.abilities : []).map((a) => (typeof a === 'string' ? a : a?.name)));
  return names.has(AUDIT) && names.has(QUEUE);
}

/**
 * Loop queue-suggestions until remaining is 0. Stops, and says why, when remaining does not fall between two calls.
 * A call the platform answers with ambiguous_outcome may or may not have stored suggestions, so it is not retried
 * blindly: the next call's remaining is trusted, and the queued count from then on is unknown (`timedOut`).
 */
async function queueAll(call, site) {
  let queued = 0, previous = Infinity, remaining = 0, ambiguous = 0, ambiguousTotal = 0, timedOut = false;
  const skipped = new Map();
  for (;;) {
    let out;
    try {
      // WP Engine AI 4 [abilities]: runs the plugin's queue action; the plugin asks WP Engine AI for each suggestion
      out = abilityOutput(await runAbility(call, site, QUEUE, { limit: QUEUE_LIMIT, dry_run: false }), 'remaining');
    } catch (e) {
      if (needsSignIn(e)) throw e;
      if (e instanceof McpToolError && e.code === 'ambiguous_outcome') {
        timedOut = true;
        previous = Infinity;                   // remaining is unknown, so the next answer can't be a stall
        ambiguous++; ambiguousTotal++;
        if (ambiguous < MAX_AMBIGUOUS_IN_A_ROW && ambiguousTotal < MAX_AMBIGUOUS_TOTAL) continue;
        const how = ambiguous >= MAX_AMBIGUOUS_IN_A_ROW ? 'twice in a row' : `${ambiguousTotal} times`;
        return { queued, skipped: skipped.size, timedOut, error: `calls timed out ${how} (ambiguous_outcome), so some suggestions may be stored: check Media > Accessibility on the site` };
      }
      return { queued, skipped: skipped.size, timedOut, error: errorText(e) };
    }
    ambiguous = 0;
    queued += Number(out.queued) || 0;
    for (const s of Array.isArray(out.skipped) ? out.skipped : []) skipped.set(s?.id, s?.reason);
    remaining = Number(out.remaining);
    if (!Number.isFinite(remaining)) return { queued, skipped: skipped.size, timedOut, error: 'the answer had no remaining count' };
    if (remaining <= 0) return { queued, skipped: skipped.size, timedOut };
    if (remaining >= previous) return { queued, skipped: skipped.size, timedOut, stalled: `stopped: ${remaining} still left after two calls, so nothing more was made` };
    previous = remaining;
  }
}

function errorText(e) {
  if (e instanceof McpToolError) return `${e.code}: ${e.message}`.slice(0, 300);
  return String(e?.message ?? e).slice(0, 300);
}

/** One site's outcome: { missing } | { notInstalled } | { connectUrl } | { error } | queue fields. */
async function checkSite(call, site, queue) {
  try {
    if (!(await hasPlugin(call, site))) return { notInstalled: true };
    // WP Engine AI 3 [abilities]: runs the plugin's audit there to count images with no alt text
    const audit = abilityOutput(await runAbility(call, site, AUDIT, { limit: 1 }), 'missing_alt');
    const missing = Number(audit.missing_alt);
    if (!Number.isFinite(missing)) throw new McpToolError(AUDIT, 'unexpected_response', 'the audit gave no missing_alt count');
    // An older plugin's audit has no pending or skipped count; then the line shows only the missing count.
    const known = audit.pending !== undefined && audit.skipped !== undefined && Number.isFinite(Number(audit.pending)) && Number.isFinite(Number(audit.skipped));
    const counts = { missing, ...(known ? { pending: Number(audit.pending), skippedImages: Number(audit.skipped) } : {}) };
    if (!queue || missing === 0) return counts;
    return { ...counts, ...(await queueAll(call, site)) };
  } catch (e) {
    if (needsSignIn(e)) throw e;
    if (e instanceof McpToolError && (e.code === 'not_personally_connected' || e.code === 'needs_reconnect')) {
      return { notConnected: true, connectUrl: e.connectUrl, error: e.connectUrl ? undefined : errorText(e) };
    }
    if (e instanceof McpToolError && e.code === 'site_requires_https') return { requiresHttps: true };
    // Only the platform's own "no such ability" code means the plugin is missing.
    if (e instanceof McpToolError && e.code === 'ability_not_found') return { notInstalled: true };
    return { error: errorText(e) };
  }
}

function lineFor(site, r, queue) {
  const label = site.label.padEnd(28);
  if (r.notInstalled) return `${label} plugin not installed (install alt-text-sweep on this site)`;
  if (r.requiresHttps) return `${label} HTTPS must be turned on for this site`;
  if (r.notConnected) return `${label} not connected${r.connectUrl ? `: ${r.connectUrl}` : ` (${r.error})`}`;
  if (r.error && r.missing === undefined) return `${label} error: ${r.error}`;
  const missing = `${r.missing} missing${r.pending === undefined ? '' : ` (${r.pending} pending review, ${r.skippedImages} skipped)`}`;
  if (!queue || r.missing === 0) return `${label} ${missing}`;
  // After a timed-out call the queued count is unknown, so only what is known is printed.
  const extras = [...(r.timedOut ? ['some calls timed out; re-checked'] : [`${r.queued} queued`]), ...(r.skipped ? [`${r.skipped} skipped`] : [])].join(', ');
  if (r.error) return `${label} ${missing} → ${r.timedOut ? '' : `${r.queued} `}queued for review, then stopped: ${r.error}`;
  return `${label} ${missing} → queued for review (${extras})${r.stalled ? `; ${r.stalled}` : ''}`;
}

/** Run the jobs with at most `limit` going at once, stopping early when `stop()` says so. Results keep their order. */
async function pool(items, limit, work, stop) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length && !stop()) {
      const i = next++;
      results[i] = await work(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// ---- commands ---------------------------------------------------------------------------------

async function sweep(options, { call, out, err }) {
  const queue = Boolean(options.queue);
  const { sites: all, warnings } = await listSites(call);
  if (!all.length) throw new UserError('You have no active sites to check.');
  const sites = options.site ? pickSite(all, options.site) : all;
  if (!options.site && !options.all && sites.length > MAX_SITES_WITHOUT_ALL) {
    throw new UserError(`You can reach ${sites.length} sites. Pass --site <name> for one site, or --all to run them all.`);
  }
  err(`${queue ? 'Queueing suggestions on' : 'Checking'} ${sites.length} site${sites.length === 1 ? '' : 's'}...`);

  let signIn = false;
  const results = await pool(sites, AT_A_TIME, async (site) => {
    try { return await checkSite(call, site, queue); } catch (e) { if (needsSignIn(e)) { signIn = true; return undefined; } throw e; }
  }, () => signIn);

  sites.forEach((site, i) => { if (results[i]) out(lineFor(site, results[i], queue)); });
  for (const w of warnings) err(`warning: ${w}`);

  // Sites left out: not connected (open the link) or HTTPS off (turn it on). Neither is a failure.
  const unconnected = results.filter((r) => r?.notConnected).length;
  const needHttps = results.filter((r) => r?.requiresHttps).length;
  const leftOut = unconnected + needHttps;
  if (leftOut) {
    const fix = unconnected && needHttps ? 'open their connect links, and turn on HTTPS where noted, to include them'
      : needHttps ? `turn on HTTPS to include ${leftOut === 1 ? 'it' : 'them'}` : 'open their connect links to include them';
    out(`\n${leftOut} site${leftOut === 1 ? '' : 's'} not included: ${fix}.`);
  }
  if (signIn) throw new UserError('Sign-in is needed. Sites after this point were not checked.', 2);
  const failed = results.filter((r) => r?.error && !r.notConnected && !r.requiresHttps).length;
  if (failed || warnings.length) return 1;
  return 0;
}

// The CLI's options. check.mjs reads the same ones, so the two can't drift.
export const OPTIONS = { report: { type: 'boolean' }, queue: { type: 'boolean' }, site: { type: 'string' }, all: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };

function readOptions(argv) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: OPTIONS,
  });
  return { ...values, command: positionals[0], extra: positionals.slice(1) };
}

/** Run the CLI and return the exit code. `call`, `login`, `logout`, `out` and `err` are replaced in the tests. */
export async function main(argv, deps = {}) {
  const out = deps.out ?? ((s) => process.stdout.write(`${s}\n`));
  const err = deps.err ?? ((s) => process.stderr.write(`${s}\n`));
  const call = deps.call ?? mcpCall;
  const doLogin = deps.login ?? (() => signIn({ openBrowser }));
  const doLogout = deps.logout ?? signOut;
  try {
    const o = readOptions(argv);
    if (o.help) { out(USAGE.trimEnd()); return 0; }
    const modes = [o.command, o.report, o.queue].filter(Boolean).length;
    if (o.extra.length || modes !== 1 || (o.command && !['login', 'logout'].includes(o.command))) {
      err(o.command && !['login', 'logout'].includes(o.command) ? `Unknown command "${o.command}".` : 'Give one command.');
      err(USAGE.trimEnd());
      return 1;
    }
    if ((o.site || o.all) && !o.queue && !o.report) throw new UserError('--site and --all go with --report or --queue.');
    if (o.command === 'login') {
      const { email } = await doLogin();
      out(email ? `Signed in as ${email}` : 'Signed in.');
      return 0;
    }
    if (o.command === 'logout') { await doLogout(); out('Signed out.'); return 0; }
    return await sweep(o, { call, out, err });
  } catch (e) {
    if (needsSignIn(e)) { err(e instanceof SignInRequired ? e.message : 'The MCP endpoint refused the sign-in token.'); err(LOGIN_HINT); return 2; }
    if (e instanceof UserError) {
      err(e.message);
      if (e.exitCode === 2) err(LOGIN_HINT);
      return e.exitCode;
    }
    if (e?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' || e?.code?.startsWith?.('ERR_PARSE_ARGS')) { err(`${e.message}\n${USAGE.trimEnd()}`); return 1; }
    err(`Error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
