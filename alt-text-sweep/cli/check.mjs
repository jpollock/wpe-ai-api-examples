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

// A site's state, from the listing alone (ADR 0001 Amendment 6; field values from the live probe).
function siteLine(site) {
  if (site.requiresHttps) return fix(`${site.label} needs HTTPS turned on first.`);
  if (site.connection === 'connected') return ok(`${site.label} is ready.`);
  if (site.connection === null || site.connection === undefined) {
    return fix(`${site.label} isn't connected for you. Open ${site.url || `https://${site.host}`}/wp-admin and connect your WordPress account.`);
  }
  return fix(`${site.label} reports "${site.connection}". Open the site's connection page in the WP Engine AI settings.`);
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
  lines.push(ok(`You can reach ${sites.length} sites.`));
  let chosen = sites;
  if (values.site) {
    try { chosen = pickSite(sites, values.site); } catch (e) { return [...lines, fix(e.message)]; }
  }
  for (const site of chosen) lines.push(siteLine(site));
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
