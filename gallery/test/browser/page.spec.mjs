import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadContent } from '../../lib/content.mjs';
import { toPageData } from '../../lib/render.mjs';

const GALLERY = fileURLToPath(new URL('../..', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const PAGE = pathToFileURL(`${GALLERY}dist/possibilities.html`).href;
const content = loadContent();
const { shared } = content;
const data = toPageData(content, REPO_ROOT);
const byId = Object.fromEntries(data.possibilities.map((p) => [p.id, p]));
const tester = byId.tester;
const campaign = byId.campaign;

test.beforeAll(() => {
  execFileSync('node', ['build.mjs'], { cwd: GALLERY, stdio: 'pipe' });
});

const open = async (page, id) => {
  await page.locator(`.tile[data-id="${id}"] .open`).click();
  await expect(page.locator('#sheet')).toBeVisible();
};
const plain = (page, html) => page.evaluate((h) => { const d = document.createElement('div'); d.innerHTML = h; return d.textContent; }, html);
const sheet = (page) => page.locator('#sheet');
// The code as text, without the number badges that ADR 0001 Amendment 8 adds to marker rows.
const codeText = (loc) => loc.evaluate((e) => { const c = e.cloneNode(true); c.querySelectorAll('.badge').forEach((b) => b.remove()); return c.textContent; });

test.describe('opens', () => {
  test.beforeEach(async ({ page }) => { await page.goto(PAGE, { waitUntil: 'domcontentloaded' }); });

  test('opens in Overview', async ({ page }) => {
    await open(page, 'tester');
    await expect(sheet(page).locator('h2#p-title')).toHaveText(tester.title);
    await expect(sheet(page).locator('.status')).toHaveText('Exists');
    await expect(sheet(page)).toContainText(shared.STATUS_DEF.Exists);
    await expect(sheet(page).locator('.modes button[data-m="call"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(sheet(page).locator('#m-call')).toBeVisible();
    await expect(sheet(page).locator('#m-build')).toBeHidden();
    await expect(sheet(page).locator('#p-stage .stage')).toBeVisible();
    await expect(sheet(page).locator('.sayline')).toHaveText(tester.say);
    await expect(sheet(page).locator('[data-copy="say"]')).toHaveText('Copy');
    const askCard = sheet(page).locator('.askcard');
    await expect(askCard.locator('.q')).toHaveText(tester.ifAsk[0]);
    await expect(askCard).toContainText(tester.ifAsk[1]);
    await expect(askCard.locator('.askref')).toHaveText('Known limit');
    await expect(askCard.locator('.linkbtn')).toHaveText('See how to build it');
  });

  test('Good to know tag says Untested for a Check ref', async ({ page }) => {
    const withCheck = data.possibilities.find((p) => p.walls[0]?.[0] === 'Check');
    test.skip(!withCheck, 'no possibility has a Check limit');
    await open(page, withCheck.id);
    await expect(sheet(page).locator('.askcard .askref')).toHaveText('Untested');
  });

  test('the closing line switches to Build it and moves focus to the switch', async ({ page }) => {
    await open(page, 'tester');
    await sheet(page).locator('.linkbtn').click();
    await expect(sheet(page).locator('#m-build')).toBeVisible();
    await expect(sheet(page).locator('#m-call')).toBeHidden();
    await expect(sheet(page).locator('.modes [data-m="build"]')).toBeFocused();
    await sheet(page).locator('.modes [data-m="call"]').click();
    await expect(sheet(page).locator('#m-call')).toBeVisible();
  });

  test('say line copies, and reports a failed copy', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await open(page, 'tester');
    const btn = sheet(page).locator('[data-copy="say"]');
    await btn.click();
    await expect(btn).toHaveText('Copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(tester.say);
    await expect(btn).toHaveText('Copy');
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('no')) }, configurable: true }));
    await btn.click();
    await expect(btn).toHaveText('Copy failed');
  });

  test('Build it lists one section per place with its labels, text and code', async ({ page }) => {
    await open(page, 'alt');
    const alt = byId.alt;
    await sheet(page).locator('.modes [data-m="build"]').click();
    const sections = sheet(page).locator('#m-build details.place-d');
    await expect(sections).toHaveCount(alt.places.length);
    for (const [i, place] of alt.places.entries()) {
      const s = sections.nth(i);
      await expect(s.locator('summary .pname')).toHaveText(shared.PLACES[place]);
      const chips = s.locator('summary .cred');
      await expect(chips).toHaveCount(alt.credBy[place].length);
      for (const [j, c] of alt.credBy[place].entries()) await expect(chips.nth(j)).toHaveText(shared.CRED[c].short);
      if (!(await s.evaluate((e) => e.open))) await s.locator('summary').click();
      await expect(s.locator('.inrepo')).toContainText(`${alt.repoDir}/${shared.REPO_DIR[place]}`);
      await expect(s.locator('.why')).not.toHaveText('');
      for (const c of alt.credBy[place]) {
        const how = s.locator('.credhow').filter({ hasText: shared.CRED[c].how });
        await expect(how).toHaveCount(1);
        if (shared.CRED[c].name !== shared.CRED[c].short) await expect(how).toContainText(`Technically a ${shared.CRED[c].name.toLowerCase()}.`);
      }
      expect(await codeText(s.locator('pre code'))).toBe(alt.code[place].text);
      await expect(s.locator('.copycode')).toHaveText('Copy code');
    }
  });

  test('side panel: agentic groups, features and limits', async ({ page }) => {
    await open(page, 'alt');
    await sheet(page).locator('.modes [data-m="build"]').click();
    const side = sheet(page).locator('#m-build .side');
    await expect(side.locator('.aggroup.api h4')).toHaveText(shared.GROUP.api.head);
    await expect(side.locator('.aggroup.app h4')).toHaveText(shared.GROUP.app.head);
    const appOnes = byId.alt.agentic.filter((a) => shared.AGENT[a[0]].by === 'app');
    expect(appOnes.length).toBeGreaterThan(0);
    await expect(side.locator('.aggroup.app li')).toHaveCount(appOnes.length);
    for (const a of appOnes) await expect(side.locator('.aggroup.app')).toContainText(`Comes from: ${shared.AGENT[a[0]].src}`);
    await expect(side.locator('.aggroup.api')).not.toContainText('Comes from:');
    await expect(side.locator('.ftag')).toHaveCount(byId.alt.caps.length);
    await expect(side.locator('.box').filter({ hasText: 'Known limits' }).locator('li')).toHaveCount(byId.alt.walls.length);
  });

  test('code is shown as text, never as HTML, and a real repo file carries its path', async ({ page }) => {
    await open(page, 'tester');
    await sheet(page).locator('.modes [data-m="build"]').click();
    const pre = sheet(page).locator('#m-build pre code').first();
    expect(await codeText(pre)).toBe(tester.code.script.text);
    // Only the marker rows, their badges and the highlighted lines are elements; the code itself is text.
    expect(await pre.locator('*:not(.hrow):not(.xrow):not(.hl):not(.badge)').count()).toBe(0);
    expect(await pre.locator('.hrow').count()).toBe(tester.connections.script.handoffs.length);
    // The tester has real code in the repo: the real-code branch shows its path and no Illustrative label.
    await expect(sheet(page).locator('.codelabel').filter({ hasText: 'In the repo: chatbot-tester/cli/chatbot-tester.mjs' })).toHaveCount(1);
    await expect(sheet(page).locator('#m-build').getByText('Illustrative')).toHaveCount(0);
    const withFile = data.possibilities.flatMap((p) => Object.entries(p.code).map(([place, c]) => ({ p, place, c }))).find((x) => !x.c.illustrative);
    if (withFile) {
      await page.keyboard.press('Escape');
      await open(page, withFile.p.id);
      await sheet(page).locator('.modes [data-m="build"]').click();
      await expect(sheet(page).locator('.codelabel').filter({ hasText: `In the repo: ${withFile.c.path}` })).toHaveCount(1);
    }
  });

  test('a copied file that imports its siblings says to get the whole folder', async ({ page }) => {
    await open(page, 'tester');
    await sheet(page).locator('.modes [data-m="build"]').click();
    await expect(sheet(page).locator('.codenote')).toHaveText('This file uses other files in chatbot-tester/cli/. To run it, get the whole folder.');
    // A real file that imports nothing from its folder carries no such line.
    await page.keyboard.press('Escape');
    await open(page, 'campaign');
    await sheet(page).locator('.modes [data-m="build"]').click();
    await expect(sheet(page).locator('.codenote')).toHaveCount(0);
  });

  test('campaign points at its real files, and the repo shows its clone line', async ({ page }) => {
    await open(page, 'campaign');
    await sheet(page).locator('.modes [data-m="build"]').click();
    const sections = sheet(page).locator('#m-build details.place-d');
    await expect(sections).toHaveCount(campaign.places.length);
    for (const [i, place] of campaign.places.entries()) {
      expect(campaign.code[place].illustrative).toBe(false);
      const s = sections.nth(i);
      if (!(await s.evaluate((e) => e.open))) await s.locator('summary').click();
      await expect(s.locator('.codelabel')).toHaveText(`In the repo: ${campaign.code[place].path}`);
      await expect(s.locator('.inrepo')).toContainText(`Lives in: ${campaign.repoDir}/${shared.REPO_DIR[place]}`);
    }
    const repo = sheet(page).locator('.repo');
    await expect(repo.locator('.clone')).toContainText('git clone https://github.com/jpollock/wpe-ai-api-examples.git');
    await expect(repo.locator('.clone [data-copy="clone"]')).toHaveCount(1);
    await expect(repo).toContainText(`${campaign.repoDir}/`);
    for (const place of campaign.places) await expect(repo.locator('.repofolders')).toContainText(shared.REPO_DIR[place]);
  });

  test('each plugin place says how to install its release zip, and other places do not', async ({ page }) => {
    const releases = 'https://github.com/jpollock/wpe-ai-api-examples/releases/latest';
    for (const id of ['alt', 'recording', 'campaign', 'gaps', 'brain']) {
      await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
      await open(page, id);
      await sheet(page).locator('.modes [data-m="build"]').click();
      const sections = sheet(page).locator('#m-build details.place-d');
      for (const [i, place] of byId[id].places.entries()) {
        const s = sections.nth(i);
        if (!(await s.evaluate((e) => e.open))) await s.locator('summary').click();
        const zip = byId[id].zips[place];
        if (!zip) { await expect(s.locator('.install'), `${id}/${place}`).toHaveCount(0); continue; }
        await expect(s.locator('.install')).toHaveText(`Install it: download ${zip} from the latest release, then in wp-admin choose Plugins > Add New Plugin > Upload Plugin.`);
        const link = s.locator('.install a');
        await expect(link).toHaveAttribute('href', releases);
        await expect(link).toHaveAttribute('target', '_blank');
        await expect(link).toHaveAttribute('rel', 'noopener');
      }
    }
  });
});

test.describe('getting started (ADR 0001 Amendment 7)', () => {
  test('each place with a setup check shows the line and copies the command; other places do not', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    for (const id of ['alt', 'gaps', 'tester', 'recording', 'slack', 'brain', 'campaign']) {
      await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
      await open(page, id);
      await sheet(page).locator('.modes [data-m="build"]').click();
      const sections = sheet(page).locator('#m-build details.place-d');
      for (const [i, place] of byId[id].places.entries()) {
        const s = sections.nth(i);
        if (!(await s.evaluate((e) => e.open))) await s.locator('summary').click();
        const ck = byId[id].checks[place];
        if (!ck) { await expect(s.locator('.setup'), `${id}/${place}`).toHaveCount(0); continue; }
        const first = ck.env ? 'copy .env.example to .env and fill it in, then from' : 'from';
        await expect(s.locator('.setup p')).toHaveText(`Check your setup: ${first} ${ck.folder}, run ${ck.command}. It only reads and spends no credits.`);
        const btn = s.locator('.setup button');
        await btn.click();
        await expect(btn).toHaveText('Copied');
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(ck.command);
      }
    }
  });

  test('the Start here tag is on the chatbot tester tile only, and its Overview gives the reason', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.tile .starthere')).toHaveCount(1);
    await expect(page.locator('.tile[data-id="tester"] .starthere')).toHaveText('Start here');
    await open(page, 'tester');
    await expect(sheet(page).locator('.ways .startwhy')).toHaveText(`Start here. ${shared.START_HERE_WHY}`);
    await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
    await open(page, 'gaps');
    await expect(sheet(page).locator('.startwhy')).toHaveCount(0);
  });
});

test.describe('demo', () => {
  test('demo controls: Pause, Back, Next and steps', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
    await open(page, 'tester');
    const cap = sheet(page).locator('.caption');
    const [c1, c2] = [await plain(page, tester.demo[0].cap), await plain(page, tester.demo[1].cap)];
    await expect(cap).toHaveText(c1);
    const play = sheet(page).locator('.play');
    await expect(play).toHaveText('Pause');
    await play.click();
    await expect(play).toHaveText('Play');
    await sheet(page).locator('.next').click();
    await expect(cap).toHaveText(c2);
    await sheet(page).locator('.back').click();
    await expect(cap).toHaveText(c1);
    await sheet(page).locator('.seg').nth(1).click();
    await expect(cap).toHaveText(c2);
    await expect(sheet(page).locator('.seg')).toHaveCount(tester.demo.length);
    await expect(sheet(page).locator('.seg').nth(1)).toHaveAttribute('aria-label', `Step 2 of ${tester.demo.length}`);
    await expect(sheet(page).locator('.screen')).toHaveAttribute('aria-hidden', 'true');
  });

  test('plays once and holds at the end with Play again', async ({ page }) => {
    await page.clock.install();
    await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
    await open(page, 'tester');
    const play = sheet(page).locator('.play');
    await page.clock.runFor(60_000);
    await expect(play).toHaveText('Play again');
    const last = await plain(page, tester.demo.at(-1).cap);
    await expect(sheet(page).locator('.caption')).toHaveText(last);
    await expect(sheet(page).locator('.screen .beat.in')).toHaveCount(await sheet(page).locator('.screen .beat').count());
    await page.clock.runFor(60_000);
    await expect(play).toHaveText('Play again');
    await expect(sheet(page).locator('.caption')).toHaveText(last);
    await play.click();
    await expect(play).toHaveText('Pause');
    await expect(sheet(page).locator('.caption')).toHaveText(await plain(page, tester.demo[0].cap));
  });
});

test.describe('reduced motion', () => {
  test.use({ reducedMotion: 'reduce' });
  test('all beats of the first frame are visible at once', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
    await open(page, 'tester');
    const beats = sheet(page).locator('.screen .beat');
    expect(await beats.count()).toBe(tester.demo[0].beats.length);
    await expect(sheet(page).locator('.screen .beat.in')).toHaveCount(tester.demo[0].beats.length);
  });
  test('auto-advance is slower', async ({ page }) => {
    await page.clock.install();
    await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
    await open(page, 'tester');
    const cap = sheet(page).locator('.caption');
    const c1 = await plain(page, tester.demo[0].cap);
    await page.clock.runFor(3000);
    await expect(cap).toHaveText(c1);
    await page.clock.runFor(2500);
    await expect(cap).toHaveText(await plain(page, tester.demo[1].cap));
  });
});

test.describe('focus and layout', () => {
  test.beforeEach(async ({ page }) => { await page.goto(PAGE, { waitUntil: 'domcontentloaded' }); });

  test('Esc closes and focus returns to the card', async ({ page }) => {
    await open(page, 'tester');
    await expect(page.locator('#p-close')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(sheet(page)).toBeHidden();
    await expect(page.locator('.tile[data-id="tester"] .open')).toBeFocused();
  });

  test('the backdrop closes and focus returns to the card', async ({ page }) => {
    await open(page, 'gaps');
    await page.mouse.click(4, 400);
    await expect(sheet(page)).toBeHidden();
    await expect(page.locator('.tile[data-id="gaps"] .open')).toBeFocused();
  });

  test('a click inside the page does not close it; the Close button does', async ({ page }) => {
    await open(page, 'tester');
    await sheet(page).locator('.sayline').click();
    await expect(sheet(page)).toBeVisible();
    await page.locator('#p-close').click();
    await expect(sheet(page)).toBeHidden();
  });

  test('page behind is inert; Tab stays inside the open page', async ({ page }) => {
    await open(page, 'tester');
    const inert = await page.evaluate(() => [...document.body.children].filter((e) => e.tagName !== 'SCRIPT' && e.id !== 'sheet').map((e) => e.inert));
    expect(inert.length).toBeGreaterThan(0);
    expect(inert.every(Boolean)).toBe(true);
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => !!document.activeElement.closest('#sheet'))).toBe(true);
    }
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Shift+Tab');
      expect(await page.evaluate(() => !!document.activeElement.closest('#sheet'))).toBe(true);
    }
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => [...document.body.children].some((e) => e.inert))).toBe(false);
  });

  test('Tab and Shift+Tab wrap inside Build it with every place expanded', async ({ page }) => {
    await open(page, 'alt');
    await sheet(page).locator('.modes [data-m="build"]').click();
    for (const d of await sheet(page).locator('details.place-d').all()) if (!(await d.evaluate((e) => e.open))) await d.locator('summary').click();
    for (const key of ['Tab', 'Shift+Tab']) {
      for (let i = 0; i < 60; i++) {
        await page.keyboard.press(key);
        expect(await page.evaluate(() => !!document.activeElement.closest('#sheet'))).toBe(true);
      }
    }
  });

  test('Close stays visible after scrolling the page to the bottom', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 500 });
    await open(page, 'alt');
    await sheet(page).locator('.modes [data-m="build"]').click();
    await sheet(page).evaluate((e) => { e.scrollTop = e.scrollHeight; });
    expect(await sheet(page).evaluate((e) => e.scrollTop)).toBeGreaterThan(100);
    await expect(page.locator('#p-close')).toBeInViewport({ ratio: 1 });
  });

  for (const mode of ['call', 'build']) {
    test(`390px: one column, no sideways scroll (${mode})`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 800 });
      for (const id of mode === 'build' ? data.possibilities.map((p) => p.id) : ['alt']) {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await open(page, id);
        if (mode === 'build') {
          await sheet(page).locator('.modes [data-m="build"]').click();
          for (const d of await sheet(page).locator('details.place-d').all()) if (!(await d.evaluate((e) => e.open))) await d.locator('summary').click();
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth), id).toBeLessThanOrEqual(390);
        const w = await sheet(page).evaluate((e) => [e.scrollWidth, e.clientWidth]);
        expect(w[0], id).toBeLessThanOrEqual(w[1]);
        const cols = await page.evaluate((m) => {
          const el = document.querySelector(m === 'call' ? '.callrow' : '.bgrid');
          return getComputedStyle(el).gridTemplateColumns.split(' ').length;
        }, mode);
        expect(cols, id).toBe(1);
        if (mode === 'build') {
          for (const td of await sheet(page).locator('table.pair td').all()) expect(await td.evaluate((e) => getComputedStyle(e).display), `${id}: paired rows stack`).toBe('block');
        }
      }
    });
  }

  test('every possibility, every demo frame: contrast with the page open', async ({ page }) => {
    test.setTimeout(240_000);
    for (const p of data.possibilities) {
      await open(page, p.id);
      await sheet(page).locator('.play').click();
      for (let n = 0; n < p.demo.length; n++) {
        await sheet(page).locator('.seg').nth(n).click();
        await page.waitForTimeout(500);
        const r = await new AxeBuilder({ page }).include('#sheet').withRules(['color-contrast']).analyze();
        expect(r.violations.map((v) => `${p.id} frame ${n + 1}: ${v.nodes.map((x) => x.target.join(' ')).join(', ')}`)).toEqual([]);
      }
      await sheet(page).locator('.modes [data-m="build"]').click();
      for (const d of await sheet(page).locator('details.place-d').all()) if (!(await d.evaluate((e) => e.open))) await d.locator('summary').click();
      const r = await new AxeBuilder({ page }).include('#sheet').withRules(['color-contrast']).analyze();
      expect(r.violations.map((v) => `${p.id} build: ${v.nodes.map((x) => x.target.join(' ')).join(', ')}`)).toEqual([]);
      await page.keyboard.press('Escape');
    }
  });

  test('Build it pauses the demo and it stays paused on return', async ({ page }) => {
    await open(page, 'tester');
    const cap = sheet(page).locator('.caption');
    const play = sheet(page).locator('.play');
    await expect(play).toHaveText('Pause');
    await sheet(page).locator('.modes [data-m="build"]').click();
    await expect(play).toHaveText('Play');
    const before = await cap.textContent();
    await page.waitForTimeout(7000);
    expect(await cap.textContent()).toBe(before);
    await sheet(page).locator('.modes [data-m="call"]').click();
    await expect(play).toHaveText('Play');
    await page.waitForTimeout(3000);
    expect(await cap.textContent()).toBe(before);
  });

  test('the active step carries aria-current and it follows every frame change', async ({ page }) => {
    await open(page, 'tester');
    const segs = sheet(page).locator('.seg');
    await sheet(page).locator('.play').click();
    await expect(segs.nth(0)).toHaveAttribute('aria-current', 'step');
    await expect(sheet(page).locator('.seg[aria-current]')).toHaveCount(1);
    await sheet(page).locator('.next').click();
    await expect(segs.nth(1)).toHaveAttribute('aria-current', 'step');
    await expect(sheet(page).locator('.seg[aria-current]')).toHaveCount(1);
    await sheet(page).locator('.back').click();
    await expect(segs.nth(0)).toHaveAttribute('aria-current', 'step');
    await segs.nth(1).click();
    await expect(segs.nth(1)).toHaveAttribute('aria-current', 'step');
    await expect(segs.nth(0)).not.toHaveAttribute('aria-current', /.*/);
  });
});

test.describe('live count', () => {
  test('is initialised before it becomes a live region, and is not rewritten when unchanged', async ({ page }) => {
    await page.addInitScript(() => {
      window.__countLog = [];
      new MutationObserver((recs) => {
        for (const r of recs) {
          const t = r.target.nodeType === 3 ? r.target.parentElement : r.target;
          if (t && t.id === 'count') window.__countLog.push(r.type === 'attributes' ? `attr:${r.attributeName}` : 'text');
        }
      }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
    const log = await page.evaluate(() => window.__countLog);
    const firstAttr = log.findIndex((l) => l.startsWith('attr:'));
    expect(firstAttr).toBeGreaterThan(0);
    expect(log.slice(firstAttr).includes('text')).toBe(false);
    await expect(page.locator('#count')).toHaveAttribute('aria-live', 'polite');
    await expect(page.locator('#count')).toHaveText('7 possibilities shown');
    await page.evaluate(() => { window.__countLog = []; document.querySelector('#f-who input').dispatchEvent(new Event('change', { bubbles: true })); });
    expect(await page.evaluate(() => window.__countLog)).toEqual([]);
  });
});

// ADR 0001 Amendment 8: the route to WP Engine AI, the "without" list, the code badges and the exit line.
const openBuild = async (page, id) => {
  await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
  await open(page, id);
  await sheet(page).locator('.modes [data-m="build"]').click();
  const sections = sheet(page).locator('#m-build details.place-d');
  for (const d of await sections.all()) if (!(await d.evaluate((e) => e.open))) await d.locator('summary').click();
  return sections;
};
const base = (f) => f.slice(f.lastIndexOf('/') + 1);

test.describe('route to WP Engine AI (ADR 0001 Amendment 8)', () => {
  test('each place shows its route, numbered WP Engine AI work, and without list', async ({ page }) => {
    for (const p of data.possibilities) {
      const sections = await openBuild(page, p.id);
      for (const [i, place] of p.places.entries()) {
        const c = p.connections[place];
        if (!c) continue;
        const s = sections.nth(i);
        const where = `${p.id}/${place}`;
        // The route: one line of chips, front hops, your code, the credential's hops, WP Engine AI.
        const chips = s.locator('.route > .chip');
        const want = [...c.front.map((t) => ['ext', t]), ['you', base(c.file)], ...c.via.map((t) => ['via', t]), ['wpe', 'WP Engine AI']];
        await expect(chips, where).toHaveCount(want.length);
        for (const [k, [cls, text]] of want.entries()) {
          await expect(chips.nth(k), `${where} chip ${k + 1}`).toHaveClass(new RegExp(`\\b${cls}\\b`));
          await expect(chips.nth(k), `${where} chip ${k + 1}`).toContainText(text);
        }
        await expect(s.locator('.route'), where).toHaveAttribute('role', 'list');
        // Paired rows: one per capability, its handoffs on the left and its "without" line on the right.
        const rows = s.locator('table.pair tbody tr');
        await expect(rows, where).toHaveCount(c.without.length);
        for (const [k, w] of c.without.entries()) {
          const row = rows.nth(k);
          const steps = c.handoffs.filter((h) => h.cap === w.cap);
          await expect(row.locator('.cap'), `${where} row ${k + 1}`).toHaveText(w.cap === 'site' ? "The site's connection" : shared.CAPS[w.cap]);
          if (w.cap === 'site') await expect(row.locator('.t'), where).toHaveText(["takes each request through this site's own WP Engine connection"]);
          else {
            await expect(row.locator('.n'), `${where} row ${k + 1}`).toHaveText(steps.map((h) => String(h.n)));
            await expect(row.locator('.t'), `${where} row ${k + 1}`).toHaveText(steps.map((h) => h.text));
          }
          await expect(row.locator('td.inst .w'), `${where} row ${k + 1}`).toHaveText(w.text);
        }
        expect(c.handoffs.every((h) => c.without.some((w) => w.cap === h.cap)), `${where}: every handoff has a row`).toBe(true);
        const order = await s.evaluate((el) => ['.valrow', '.codewrap', '.exitline'].map((q) => el.querySelector(q)).every((n, k, a) => n && (k === 0 || (a[k - 1].compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING))));
        expect(order, `${where}: route, then code, then exit line`).toBe(true);
      }
    }
  });

  test('code badges match the route numbers', async ({ page }) => {
    for (const p of data.possibilities) {
      const sections = await openBuild(page, p.id);
      for (const [i, place] of p.places.entries()) {
        const c = p.connections[place];
        if (!c) continue;
        const pre = sections.nth(i).locator('.codewrap pre');
        const inFile = [...c.handoffs].sort((a, b) => a.markerLine - b.markerLine);
        await expect(pre.locator('.hrow .badge'), `${p.id}/${place}`).toHaveText(inFile.map((h) => String(h.n)));
        for (const h of inFile) {
          const row = pre.locator(`.hrow[data-l="${h.markerLine}"]`);
          await expect(row, `${p.id}/${place} handoff ${h.n}`).toContainText(h.text);
          await expect(pre.locator(`[data-l="${h.line}"]`), `${p.id}/${place} handoff ${h.n} target`).toHaveClass(/\bhl\b/);
        }
      }
    }
  });

  test('the exit line names the file, line and code', async ({ page }) => {
    for (const p of data.possibilities) {
      const sections = await openBuild(page, p.id);
      for (const [i, place] of p.places.entries()) {
        const c = p.connections[place];
        if (!c) continue;
        await expect(sections.nth(i).locator('.exitline'), `${p.id}/${place}`).toHaveText(c.exits.map((e) => `The request leaves in ${e.file} line ${e.line}: ${e.code}`));
      }
    }
  });

  test('Copy code copies the file exactly as in the repo', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    for (const id of ['tester', 'recording']) {
      const sections = await openBuild(page, id);
      const p = byId[id];
      const file = p.connections[p.places[0]].file;
      await sections.nth(0).locator('.copycode').click();
      const got = await page.evaluate(() => navigator.clipboard.readText());
      expect(got, id).toBe(readFileSync(`${REPO_ROOT}${file}`, 'utf8'));
      expect(got).toContain('// WP Engine AI 1 [');
    }
  });

  test('marker text with < & and a backtick shows literally', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
    const odd = 'a <b> & `c`';
    await page.evaluate((t) => {
      const u = UC.find((x) => x.id === 'tester');
      const h = u.connections.script.handoffs[0];
      h.text = t;
      const lines = u.code.script.text.split('\n');
      lines[h.markerLine - 1] = lines[h.markerLine - 1].replace(/: .*$/, `: ${t}`);
      u.code.script.text = lines.join('\n');
    }, odd);
    await open(page, 'tester');
    await sheet(page).locator('.modes [data-m="build"]').click();
    await expect(sheet(page).locator('table.pair .t').first()).toHaveText(odd);
    await expect(sheet(page).locator('.codewrap pre .hrow', { hasText: odd })).toHaveCount(1);
    expect(await sheet(page).locator('.route b, .codewrap b').count()).toBe(0);
  });

  test('no route, list or exit line for a place without connections', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => { UC.find((x) => x.id === 'tester').connections.script = null; });
    await open(page, 'tester');
    await sheet(page).locator('.modes [data-m="build"]').click();
    for (const q of ['.route', '.pair', '.exitline', '.hrow']) await expect(sheet(page).locator(q), q).toHaveCount(0);
    await expect(sheet(page).locator('.codewrap pre')).toHaveCount(1);
  });

  test('Build it passes colour contrast for tester and recording', async ({ page }) => {
    for (const id of ['tester', 'recording']) {
      await openBuild(page, id);
      const r = await new AxeBuilder({ page }).include('#sheet').withRules(['color-contrast']).analyze();
      expect(r.violations.map((v) => `${id}: ${v.nodes.map((x) => x.target.join(' ')).join(', ')}`)).toEqual([]);
    }
  });
});
