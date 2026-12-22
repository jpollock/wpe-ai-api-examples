import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadContent, validate } from '../lib/content.mjs';

const c = loadContent();
const byId = (id) => c.possibilities.find((p) => p.id === id);
const allStrings = (v, out = []) => {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => allStrings(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => allStrings(x, out));
  return out;
};

test('loads seven possibilities in mock order', () => {
  assert.deepEqual(c.possibilities.map((p) => p.id), ['alt', 'gaps', 'tester', 'recording', 'slack', 'brain', 'campaign']);
});

test('validate returns no errors', () => {
  assert.deepEqual(validate(c), []);
});

test('validate catches a missing field', () => {
  const clone = structuredClone(c);
  delete clone.possibilities.find((p) => p.id === 'tester').say;
  const errs = validate(clone);
  assert.equal(errs.length, 1);
  assert.match(errs[0], /tester/);
  assert.match(errs[0], /say/);
});

test('validate catches a bad status, a place without code, and a term frame without runs', () => {
  const clone = structuredClone(c);
  const t = clone.possibilities.find((p) => p.id === 'tester');
  t.status = 'Maybe';
  delete t.illustrative.script;
  delete t.code.script; // the tester now has real code in the repo
  delete t.demo[0].runs;
  const errs = validate(clone).join('\n');
  assert.match(errs, /tester.*status/);
  assert.match(errs, /tester.*script/);
  assert.match(errs, /tester.*runs/);
});

test('every place has an illustrative or code entry, and credBy covers every place', () => {
  for (const p of c.possibilities) {
    for (const place of p.places) {
      assert.ok(p.code?.[place] || p.illustrative?.[place], `${p.id}/${place}`);
      assert.ok(Array.isArray(p.credBy?.[place]) && p.credBy[place].length, `${p.id}/${place} credBy`);
    }
  }
});

test('credential labels', () => {
  assert.equal(c.shared.CRED.key.short, 'API key');
  for (const s of [...allStrings(c.shared), ...c.possibilities.flatMap((p) => allStrings(p))]) {
    assert.ok(!new RegExp(['project', 'key'].join(' '), 'i').test(s));
  }
});

test('shared holds what the possibility page needs', () => {
  for (const k of ['CRED', 'PLACES', 'PLACE_SUB', 'CAPS', 'WHO', 'AGENT', 'BY', 'GROUP', 'STATUS_DEF', 'REPO_DIR', 'WHY']) {
    assert.ok(c.shared[k], k);
  }
  // ADR 0001 Amendment 3: the clone line shows the public repository.
  assert.equal(c.shared.repoUrl, 'https://github.com/jpollock/wpe-ai-api-examples.git');
});

test('illustrative code is plain text', () => {
  for (const p of c.possibilities) {
    for (const t of Object.values(p.illustrative)) assert.ok(!/<span|&lt;|&gt;|&amp;/.test(t), p.id);
  }
});

test('C1: alt is marked Exists, and its done frame no longer claims the AI connection', () => {
  const a = byId('alt');
  assert.equal(a.status, 'Exists');
  assert.ok(a.demo.every((f) => !f.cap.includes('AI connection did the work')));
  assert.equal(a.demo[2].cap, '<b>One approval saves all 38.</b>');
});

test('C2: gaps say and phone beat', () => {
  const g = byId('gaps');
  assert.ok(g.say.includes('the bot uses their answers straight away'));
  assert.ok(!g.say.includes("site's knowledge"));
  assert.ok(g.demo.every((f) => f.beats.every((b) => !b.includes("Added to your site's knowledge"))));
  assert.ok(g.demo[1].beats.some((b) => b.includes('Saved. The bot will use this answer. 6 questions left this month.')));
});

test('C-1: the last gaps frame is the owner page check, and no frame claims answers persist or a month-over-month count', () => {
  const g = byId('gaps');
  const last = g.demo.at(-1);
  assert.equal(last.surface, 'phone');
  assert.equal(last.cap, "<b>Check the bot before the page closes.</b> Ask a visitor's question and the bot answers in the owner's words.");
  assert.ok(!last.runs);
  const text = g.demo.map((f) => `${f.cap} ${f.beats.join(' ')}`).join(' ');
  assert.ok(!/was 7|Next month|gap closed/i.test(text));
});

test("C3: gaps fanout names the API key's account", () => {
  for (const id of ['gaps']) {
    const f = byId(id).agentic.find(([k]) => k === 'fanout');
    assert.ok(f[1].includes("the API key's account"), id);
  }
});

test('C4: tester agent text', () => {
  const a = byId('tester').agentic.find(([k]) => k === 'agent');
  assert.ok(a[1].includes('stand-in'));
});

test('C5: tester is Exists and keeps multistep and the compare frame', () => {
  const t = byId('tester');
  assert.equal(t.status, 'Exists');
  assert.ok(t.agentic.some(([k]) => k === 'multistep'));
  assert.ok(t.demo.some((f) => f.beats[0].includes('--compare last')));
});

test('C7: alt ifAsk answer', () => {
  assert.ok(byId('alt').ifAsk[1].includes('plugin is on each site'));
});

test("C8: campaign ifAsk answer", () => {
  assert.ok(byId('campaign').ifAsk[1].startsWith("Yes, if the brand's server holds an API key"));
});

test('validate rejects absolute and parent-directory code paths', () => {
  for (const bad of ['/etc/passwd', '../secret.mjs', 'a/../../b.mjs', 'a\\..\\b.mjs']) {
    const clone = structuredClone(c);
    clone.possibilities.find((p) => p.id === 'tester').code = { script: bad };
    const errs = validate(clone).join('\n');
    assert.match(errs, /tester.*code.*script/, bad);
  }
  const ok = structuredClone(c);
  ok.possibilities.find((p) => p.id === 'tester').code = { script: 'chatbot-tester/cli/chatbot-tester.mjs' };
  assert.deepEqual(validate(ok), []);
});

test('final review I-3: the agency frame passes --all, and the recording frames make no duration claim the code does not back', () => {
  const termFrame = byId('alt').demo.find((f) => f.surface === 'term' && f.runs);
  assert.match(termFrame.runs, /--queue --all$/);
  assert.ok(termFrame.beats[0].includes('node alt-sweep.mjs --queue --all'));
  const rec = allStrings(byId('recording').demo).join('\n');
  // 14:31 is the length run live through the plugin (ADR 0007, Amendment 2); the cap is 15 minutes.
  assert.ok(rec.includes('founder-interview.mp3 · 14:31'), 'the recording names the length that was run live');
  assert.ok(rec.includes('Spoken summary</b> ready · 0:19'));
  assert.doesNotMatch(rec, /14:02|14-minute|3:40|Audio version/);
  for (const [, m, sec] of rec.matchAll(/\b(\d{1,2}):(\d{2})\b/g)) {
    assert.ok(Number(m) * 60 + Number(sec) <= 900, `no length over the 15-minute cap: ${m}:${sec}`);
  }
});

// ADR 0001 Amendment 7: one possibility is marked Start here, and it must exist.
test('START_HERE names the chatbot tester, with the README\'s reason', () => {
  assert.equal(c.shared.START_HERE, 'tester');
  assert.equal(c.shared.START_HERE_WHY, 'Needs the least setup: one API key and one site with its knowledge base on.');
  assert.deepEqual(validate(c), []);
});
test('validate rejects a START_HERE that names no possibility', () => {
  const clone = structuredClone(c);
  clone.shared.START_HERE = 'nope';
  assert.match(validate(clone).join('\n'), /shared\.json: field "START_HERE" must name a possibility/);
});

// ADR 0001 Amendment 8: the route and the "without" lines.
test('WITHOUT covers every CAPS key and site', () => {
  assert.deepEqual(Object.keys(c.shared.WITHOUT).sort(), [...Object.keys(c.shared.CAPS), 'site'].sort());
  for (const v of Object.values(c.shared.WITHOUT)) assert.equal(typeof v, 'string');
});
test('ROUTE has key, signin and site, and FRONT has bot, node and editor', () => {
  assert.deepEqual(c.shared.ROUTE, {
    key: ['HTTPS with AI_API_KEY'],
    signin: ['Your sign-in', 'WP Engine MCP server', 'The plugin on each site', "That site's WP Engine connection"],
    site: ["This site's WP Engine connection"],
  });
  assert.deepEqual(c.shared.FRONT, {
    bot: ['Slack (Socket Mode)'],
    node: ["The owner's browser"],
    editor: ['The block in the editor (block.js)', "The plugin's REST route"],
  });
});
test('validate rejects a WITHOUT key that is missing', () => {
  const clone = structuredClone(c);
  delete clone.shared.WITHOUT.kb;
  assert.match(validate(clone).join('\n'), /shared\.json: field "WITHOUT" is missing "kb"/);
});
