// ADR 0001 Amendment 9: the explainer video beside the intro, built from the test fixture.
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const GALLERY = fileURLToPath(new URL('../..', import.meta.url));
const OUT = join(mkdtempSync(join(tmpdir(), 'explainer-page-')), 'possibilities.html');
const PAGE = pathToFileURL(OUT).href;

test.beforeAll(() => {
  execFileSync('node', ['build.mjs'], {
    cwd: GALLERY,
    stdio: 'pipe',
    env: { ...process.env, GALLERY_OUT: OUT, GALLERY_EXPLAINER: join(GALLERY, 'test/fixtures/explainer.json') },
  });
});

test('the video has controls, the poster and English captions on by default', async ({ page }) => {
  await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
  const video = page.locator('.explainer video');
  await expect(video).toHaveCount(1);
  expect(await video.evaluate((v) => v.controls)).toBe(true);
  await expect(video).toHaveAttribute('poster', 'https://example.com/media/explainer-poster.png');
  const track = video.locator('track');
  await expect(track).toHaveAttribute('kind', 'captions');
  await expect(track).toHaveAttribute('srclang', 'en');
  expect(await track.evaluate((t) => t.default)).toBe(true);
  await expect(page.locator('.explainer h2')).toHaveText('New to the API? Watch this first.');
  await expect(page.locator('.explainer .explainer-blurb')).toContainText('the ways in');
  await expect(page.locator('.explainer .explainer-meta')).toContainText('2:56 · captions on');
});

test('the band sits below the intro and above the tiles', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
  const intro = await page.locator('.intro').boundingBox();
  const band = await page.locator('.explainer').boundingBox();
  const tiles = await page.locator('.showroom').boundingBox();
  expect(band.y).toBeGreaterThanOrEqual(intro.y + intro.height);
  expect(tiles.y).toBeGreaterThanOrEqual(band.y + band.height);
  const bg = await page.locator('.explainer').evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(bg).toBe('rgb(19, 32, 58)');
});

test('1280px: the video is right of the heading and takes over half the band', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
  const h2 = await page.locator('.explainer h2').boundingBox();
  const band = await page.locator('.explainer').boundingBox();
  const fig = await page.locator('.explainer figure').boundingBox();
  expect(fig.x).toBeGreaterThan(h2.x + h2.width - 1);
  expect(fig.width / band.width).toBeGreaterThan(0.5);
});

test('390px: the video is below the text and nothing scrolls sideways', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
  const meta = await page.locator('.explainer .explainer-meta').boundingBox();
  const fig = await page.locator('.explainer figure').boundingBox();
  expect(fig.y).toBeGreaterThanOrEqual(meta.y + meta.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('the band passes contrast', async ({ page }) => {
  await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
  const r = await new AxeBuilder({ page }).include('.explainer').withRules(['color-contrast']).analyze();
  expect(r.violations).toEqual([]);
});
