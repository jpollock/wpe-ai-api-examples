import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadContent } from '../../lib/content.mjs';

const GALLERY = fileURLToPath(new URL('../..', import.meta.url));
const PAGE = pathToFileURL(`${GALLERY}dist/possibilities.html`).href;
const { shared, possibilities } = loadContent();

test.beforeAll(() => {
  execFileSync('node', ['build.mjs'], { cwd: GALLERY, stdio: 'pipe' });
});

test.beforeEach(async ({ page }) => {
  await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
});

const tile = (page, p) => page.locator(`.tile[data-id="${p.id}"]`);

test('seven cards render', async ({ page }) => {
  await expect(page.locator('h1')).toHaveText('Things people build with the AI API');
  await expect(page.locator('.tile')).toHaveCount(7);
  for (const p of possibilities) {
    const t = tile(page, p);
    await expect(t.locator('h2')).toHaveText(p.title);
    await expect(t.locator('.agline')).toContainText('The API:');
    await expect(t.locator('.agline')).toContainText('Not the API:');
    const rows = t.locator('.runs > div:not(.rh)');
    await expect(rows).toHaveCount(p.places.length);
    await expect(t.locator('.runs .rh')).toContainText('Build it as');
    await expect(t.locator('.runs .rh')).toContainText('It needs');
    for (const [i, place] of p.places.entries()) {
      await expect(rows.nth(i).locator('dt')).toHaveText(shared.PLACES[place]);
      const chips = rows.nth(i).locator('.cred');
      await expect(chips).toHaveCount(p.credBy[place].length);
      for (const [j, c] of p.credBy[place].entries()) await expect(chips.nth(j)).toHaveText(shared.CRED[c].short);
    }
  }
});

test('who filter', async ({ page }) => {
  for (const w of ['agency', 'dev']) await page.locator(`#f-who input[value="${w}"]`).uncheck();
  const ids = await page.locator('.tile').evaluateAll((els) => els.map((e) => e.dataset.id));
  const expected = possibilities.filter((p) => p.who.includes('brand')).map((p) => p.id);
  expect(ids).toEqual(expected);
  expect(ids).toEqual(expect.arrayContaining(['alt', 'recording', 'slack', 'campaign']));
  await expect(page.locator('#tiles-empty')).toBeHidden();
});

test('empty state', async ({ page }) => {
  for (const w of ['agency', 'brand', 'dev']) await page.locator(`#f-who input[value="${w}"]`).uncheck();
  await expect(page.locator('.tile')).toHaveCount(0);
  const empty = page.locator('#tiles-empty');
  await expect(empty).toBeVisible();
  await expect(empty).toHaveText('Nothing matches those filters. Clear one to see more.');
});

test('agentic filter narrows the cards', async ({ page }) => {
  await page.locator('#f-ag input[value="hitl"]').check();
  const ids = await page.locator('.tile').evaluateAll((els) => els.map((e) => e.dataset.id));
  expect(ids).toEqual(possibilities.filter((p) => p.agentic.some((a) => a[0] === 'hitl')).map((p) => p.id));
  await page.locator('#f-ag input[value=""]').check();
  await expect(page.locator('.tile')).toHaveCount(7);
});

test('credential key lists the three plain labels and meanings, without the technical terms', async ({ page }) => {
  const key = page.locator('.credkey');
  await expect(key.locator('h2')).toHaveText('What it needs');
  for (const c of ['site', 'signin', 'key']) {
    await expect(key).toContainText(shared.CRED[c].short);
    await expect(key).toContainText(shared.CRED[c].how);
  }
  const text = (await page.locator('.filters').textContent()).toLowerCase();
  expect(text).not.toContain('site token');
  expect(text).not.toContain('sign-in token');
});

test('each card has one button named by its title, and its dl stays a dl', async ({ page }) => {
  for (const p of possibilities) {
    const t = tile(page, p);
    await expect(t).toHaveJSProperty('tagName', 'ARTICLE');
    await expect(t.locator('button')).toHaveCount(1);
    await expect(t.getByRole('button', { name: p.title, exact: true })).toHaveCount(1);
    const dl = t.locator('dl.runs');
    await expect(dl).toHaveCount(1);
    expect(await dl.evaluate((e) => e.getAttribute('role'))).toBeNull();
    const snap = await dl.ariaSnapshot();
    expect(snap).not.toMatch(/presentation|none/);
    expect(snap).toMatch(/- term:/);
    expect(snap).toMatch(/- definition:/);
    expect(await t.locator('dt').count()).toBe(p.places.length);
  }
});

test('filtering announces the count', async ({ page }) => {
  const status = page.locator('#count');
  expect(await status.getAttribute('aria-live')).toBe('polite');
  await expect(status).toHaveText('7 possibilities shown');
  for (const w of ['agency', 'dev']) await page.locator(`#f-who input[value="${w}"]`).uncheck();
  const n = possibilities.filter((p) => p.who.includes('brand')).length;
  await expect(status).toHaveText(`${n} possibilities shown`);
  await page.locator('#f-ag input[value="hitl"]').check();
  const m = possibilities.filter((p) => p.who.includes('brand') && p.agentic.some((a) => a[0] === 'hitl')).length;
  await expect(status).toHaveText(m === 1 ? '1 possibility shown' : `${m} possibilities shown`);
});

test('content strings render as literal text', async ({ page }) => {
  const dir = mkdtempSync(join(tmpdir(), 'esc-'));
  mkdirSync(join(dir, 'possibilities'));
  const src = new URL('../../content/', import.meta.url);
  const sh = JSON.parse(readFileSync(new URL('shared.json', src), 'utf8'));
  sh.CRED.key.short = 'Key <i>&';
  writeFileSync(join(dir, 'shared.json'), JSON.stringify(sh));
  for (const p of possibilities) {
    const c = structuredClone(p);
    if (p.id === 'tester') { c.title = 'Odd <b>& "title"'; c.short = "<u>x</u> 'y'"; }
    writeFileSync(join(dir, 'possibilities', `${p.id}.json`), JSON.stringify(c));
  }
  const out = join(dir, 'out.html');
  execFileSync('node', ['build.mjs'], { cwd: GALLERY, stdio: 'pipe', env: { ...process.env, GALLERY_CONTENT_DIR: dir, GALLERY_OUT: out } });
  await page.goto(pathToFileURL(out).href, { waitUntil: 'domcontentloaded' });
  const t = page.locator('.tile[data-id="tester"]');
  await expect(t.locator('h2')).toHaveText('Odd <b>& "title"');
  await expect(t.locator('b')).toHaveCount(2); // the two agline labels, not injected markup
  await expect(t.locator('u')).toHaveCount(0);
  await expect(page.locator('.credkey')).toContainText('Key <i>&');
  await expect(page.locator('.credkey i')).toHaveCount(0);
});

test('card preview is decorative and shows the first demo frame', async ({ page }) => {
  const peeks = page.locator('.tile .peek');
  await expect(peeks).toHaveCount(7);
  expect(await peeks.evaluateAll((els) => els.every((e) => e.getAttribute('aria-hidden') === 'true'))).toBe(true);
  await expect(tile(page, possibilities[0]).locator('.peek .surface')).toHaveCount(1);
});

test('no sideways scroll at 390px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('contrast', async ({ page }) => {
  const r = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
  expect(r.violations.map((v) => v.nodes.map((n) => n.target.join(' ')))).toEqual([]);
});

test('axe finds no other violations on the Showroom', async ({ page }) => {
  const r = await new AxeBuilder({ page }).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
});

test('not by colour alone', async ({ page }) => {
  await page.addStyleTag({ content: '* { color: inherit !important; background: none !important }' });
  for (const p of possibilities) {
    const t = tile(page, p);
    await expect(t.locator('.agline')).toContainText('The API:');
    await expect(t.locator('.agline')).toContainText('Not the API:');
    for (const place of p.places) {
      const chips = t.locator('.runs .cred');
      const texts = (await chips.allTextContents()).map((s) => s.trim());
      for (const c of p.credBy[place]) expect(texts).toContain(shared.CRED[c].short);
    }
  }
  const chips = page.locator('.runs .cred');
  const n = await chips.count();
  expect(n).toBeGreaterThan(0);
  for (let i = 0; i < n; i++) expect((await chips.nth(i).textContent()).trim().length).toBeGreaterThan(0);
});
