// Check your setup before the first run. It only reads: no writes, no abilities, no credits, and it never
// opens a browser. Sign in first with `node alt-sweep.mjs login`.
//
//   node check.mjs [--site <name>]
//
// It takes the same options as alt-sweep.mjs, prints one line per item, and exits 1 if anything needs fixing.
// Its only MCP calls are list_accounts and list_account_sites, the listing alt-sweep.mjs already does.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { OPTIONS, listSites, pickSite } from './alt-sweep.mjs';
import { McpToolError, call as mcpCall } from './mcp.mjs';
import { SignInRequired, paths } from './signin.mjs';

const NOT_CHECKED = 'that AI is turned on for each site, or that the plugin is installed. alt-sweep.mjs --report shows both.';
const SIGN_IN = "You're not signed in. Run node alt-sweep.mjs login to sign in in your browser.";

const ok = (text) => ({ ok: true, text });
const fix = (text) => ({ ok: false, text });

export const formatReport = (lines) =>
  [...lines.map((l) => (l.ok ? `OK   ${l.text}` : `Fix: ${l.text}`)), `Not checked: ${NOT_CHECKED}`].join('\n');

export const exitCode = (lines) => (lines.every((l) => l.ok) ? 0 : 1);

/** Is there a saved sign-in with a refresh token? Reads the token file only: no network, no refresh. */
export function hasSavedSignIn(file = paths().tokens) {
  try {
    const map = JSON.parse(readFileSync(file, 'utf8'));
    return Object.values(map ?? {}).some((t) => typeof t?.refresh_token === 'string' && t.refresh_token !== '');
  } catch {
    return false;
  }
}

const needsSignIn = (e) => e instanceof SignInRequired || (e instanceof McpToolError && e.code === 'unauthorized');

function nodeLine(version) {
  return Number(String(version).split('.')[0]) >= 22 ? ok(`Node ${version}`) : fix(`Node ${version} is too old. Install Node 22 or later.`);
}

const MAX_SITES_WITHOUT_ALL = 5; // the CLI stops above this without --site or --all

const isReady = (site) => !site.requiresHttps && site.connection === 'connected';
const siteUrl = (site) => site.url || `https://${site.host}`;

// Why a site isn't ready, from the listing alone (ADR 0001 Amendment 6; field values from the live probe).
function whyNotReady(site) {
  if (site.requiresHttps) return 'needs HTTPS turned on first';
  if (site.connection === null || site.connection === undefined) return `isn't connected for you. Open ${siteUrl(site)}/wp-admin and connect your WordPress account`;
  return `reports "${site.connection}". Open the site's connection page in the WP Engine AI settings`;
}

// A site you named with --site: not ready is a Fix.
function namedSiteLine(site) {
  return isReady(site) ? ok(`${site.label} is ready.`) : fix(`${site.label} ${whyNotReady(site)}.`);
}

// Every site: the CLI leaves out a site that isn't ready, so the check does too, and says why.
function listedSiteLine(site) {
  if (isReady(site)) return ok(`${site.label} is ready.`);
  const why = whyNotReady(site);
  return ok(`${site.label} is left out: it ${why}${why.endsWith('account') ? ' to include it' : ''}.`);
}

export async function runChecks(argv, {
  nodeVersion = process.versions.node,
  hasSavedSignIn: signedIn = () => hasSavedSignIn(),
  call = mcpCall,
} = {}) {
  const { values } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  const lines = [nodeLine(nodeVersion)];
  if (!signedIn()) return [...lines, fix(SIGN_IN)];
  let listed;
  try {
    listed = await listSites(call);
  } catch (e) {
    if (needsSignIn(e)) return [...lines, fix(SIGN_IN)];
    return [...lines, fix(`Couldn't list your sites (${e?.code ?? e?.message ?? 'error'}). Try again in a minute.`)];
  }
  for (const w of listed.warnings) lines.push(fix(`${w.charAt(0).toUpperCase()}${w.slice(1)}.`));
  const { sites } = listed;
  if (!sites.length) return [...lines, fix('Your sign-in reaches no sites. Check you signed in with the right account.')];
  const ready = sites.filter(isReady).length;
  const reach = `You can reach ${sites.length} sites. ${ready} ${ready === 1 ? 'is' : 'are'} ready.`;
  if (values.site) {
    lines.push(ok(reach));
    let chosen;
    try { chosen = pickSite(sites, values.site); } catch (e) { return [...lines, fix(e.message)]; }
    for (const site of chosen) lines.push(namedSiteLine(site));
    return lines;
  }
  if (sites.length > MAX_SITES_WITHOUT_ALL && !values.all) {
    lines.push(fix(`You can reach ${sites.length} sites. Run with --site <name> for one site, or --all for every site.`));
  } else if (!ready) {
    lines.push(fix(`None of your ${sites.length} sites is ready. Connect your WordPress account on a site, or turn on HTTPS, to include it.`));
  } else {
    lines.push(ok(reach));
  }
  for (const site of sites) lines.push(listedSiteLine(site));
  return lines;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runChecks(process.argv.slice(2)).then((lines) => {
    console.log(formatReport(lines));
    process.exitCode = exitCode(lines);
  }, (error) => {
    console.log(`Fix: ${error.message}`);
    process.exitCode = 1;
  });
}
