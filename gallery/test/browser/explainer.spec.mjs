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
  const video = page.locator('.intro video');
  await expect(video).toHaveCount(1);
  expect(await video.evaluate((v) => v.controls)).toBe(true);
  await expect(video).toHaveAttribute('poster', 'https://example.com/media/explainer-poster.png');
  const track = video.locator('track');
  await expect(track).toHaveAttribute('kind', 'captions');
  await expect(track).toHaveAttribute('srclang', 'en');
  expect(await track.evaluate((t) => t.default)).toBe(true);
  await expect(page.locator('.intro .explainer-blurb')).toContainText('New to the API?');
  await expect(page.locator('.intro figcaption')).toContainText('2:56 · captions on');
});

test('1280px: the video sits beside the text', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
  const h1 = await page.locator('.intro h1').boundingBox();
  const fig = await page.locator('.intro figure').boundingBox();
  expect(fig.x).toBeGreaterThan(h1.x + h1.width - 1);
  expect(fig.y).toBeLessThan(h1.y + h1.height);
  expect(fig.width / 1280).toBeGreaterThan(0.3);
});

test('390px: the video is below the text and nothing scrolls sideways', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
  const blurb = await page.locator('.intro .explainer-blurb').boundingBox();
  const fig = await page.locator('.intro figure').boundingBox();
  expect(fig.y).toBeGreaterThanOrEqual(blurb.y + blurb.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('the intro passes contrast', async ({ page }) => {
  await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
  const r = await new AxeBuilder({ page }).include('.intro').withRules(['color-contrast']).analyze();
  expect(r.violations).toEqual([]);
});
