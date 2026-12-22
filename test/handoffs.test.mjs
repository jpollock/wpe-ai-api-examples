// ADR 0001 Amendment 8: the WP Engine AI handoff and exit markers in example code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readHandoffs, readExits, validateHandoffs, AUTH } from '../scripts/handoffs.mjs';

const CAPS = ['kb', 'chat', 'image', 'speech', 'abilities', 'agents', 'collections'];

test('readHandoffs finds number, cap, text and the next code line', () => {
  const text = [
    "import { x } from './x.mjs';",
    '',
    "  // WP Engine AI 1 [kb]: searches this site's knowledge base",
    '  const kb = await findKnowledgeBase(host);',
  ].join('\n');
  assert.deepEqual(readHandoffs(text), [{ n: 1, cap: 'kb', text: "searches this site's knowledge base", line: 4, markerLine: 3 }]);
});

test('a marker followed by a blank line marks the next non-blank line', () => {
  const text = ['x();', '// WP Engine AI 1 [agents]: runs the conversation', '', 'await ask(bot, q);'].join('\n');
  assert.equal(readHandoffs(text)[0].line, 4);
});

test('readExits reads the auth and the code line', () => {
  const text = [
    'export async function api(method, path, body) {',
    '  // WP Engine AI: the request leaves here (API key).',
    '  const res = await fetch(API + path, {',
  ].join('\n');
  assert.deepEqual(readExits(text, 'a/cli/wpengine.mjs'), [
    { file: 'a/cli/wpengine.mjs', line: 3, markerLine: 2, code: 'const res = await fetch(API + path, {', auth: 'API key' },
  ]);
});

test('CRLF text parses the same as LF', () => {
  const lf = ['// WP Engine AI 1 [kb]: finds it', 'a();', "// WP Engine AI: the request leaves here (this site's WP Engine connection).", 'b();'].join('\n');
  const crlf = lf.replace(/\n/g, '\r\n');
  assert.deepEqual(readHandoffs(crlf), readHandoffs(lf));
  assert.deepEqual(readExits(crlf, 'f'), readExits(lf, 'f'));
  assert.equal(readExits(lf, 'f')[0].auth, "this site's WP Engine connection");
});

test('validateHandoffs reports gaps, repeats, unknown caps and an empty file, naming the file', () => {
  const h = (n, cap = 'kb') => ({ n, cap, text: 't', line: n + 1, markerLine: n });
  assert.deepEqual(validateHandoffs([h(1), h(2, 'agents')], CAPS, 'x.mjs'), []);
  assert.match(validateHandoffs([h(1), h(2), h(4)], CAPS, 'x.mjs').join('\n'), /x\.mjs.*1\.\.3/);
  assert.match(validateHandoffs([h(1), h(1)], CAPS, 'x.mjs').join('\n'), /x\.mjs.*repeat/);
  assert.match(validateHandoffs([h(1, 'nope')], CAPS, 'x.mjs').join('\n'), /x\.mjs.*nope/);
  assert.match(validateHandoffs([], CAPS, 'x.mjs').join('\n'), /x\.mjs.*no handoff/);
});

test('a near-miss marker is not read', () => {
  assert.deepEqual(readHandoffs('// WP Engine AI 2 agents: x\nf();'), []);
  assert.deepEqual(readHandoffs('/* WP Engine AI 1 [kb]: x */\nf();'), []);
  assert.deepEqual(readExits('// WP Engine AI: the request leaves here (a token).\nf();', 'f'), []);
});

test('AUTH maps each credential to its exit wording', () => {
  assert.deepEqual(AUTH, { key: 'API key', signin: 'your sign-in', site: "this site's WP Engine connection" });
});

test('a handoff and an exit stacked above one call both point at it', () => {
  const text = [
    'function draft() {',
    "\t// WP Engine AI 1 [chat]: writes the page",
    "\t// WP Engine AI: the request leaves here (this site's WP Engine connection).",
    '\t$builder = wp_ai_client_prompt( $prompt );',
    '}',
  ].join('\n');
  assert.equal(readHandoffs(text)[0].line, 4);
  const [exit] = readExits(text, 'x.php');
  assert.equal(exit.line, 4);
  assert.equal(exit.code, '$builder = wp_ai_client_prompt( $prompt );');
});
