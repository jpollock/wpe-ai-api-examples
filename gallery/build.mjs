import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadContent, validate } from './lib/content.mjs';
import { toPageData, embedJSON } from './lib/render.mjs';
import { readExplainer, explainerMarkup } from './lib/explainer.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
// The two overrides exist so a test can build from bad content without touching the real files.
const contentDir = process.env.GALLERY_CONTENT_DIR;
const outFile = process.env.GALLERY_OUT ?? `${HERE}dist/possibilities.html`;
const WARN_BYTES = 250 * 1024;

const content = contentDir ? loadContent(pathToFileURL(contentDir.replace(/\/?$/, '/'))) : loadContent();
const errors = validate(content);
if (errors.length) {
  console.error(`Content is not valid:\n${errors.map((e) => `  ${e}`).join('\n')}`);
  process.exit(1);
}

// ADR 0001 Amendment 9: an optional explainer video, set only by builds that have one.
let explainer = null;
if (process.env.GALLERY_EXPLAINER) {
  try {
    explainer = readExplainer(process.env.GALLERY_EXPLAINER);
  } catch (e) {
    console.error(`GALLERY_EXPLAINER is not valid: ${e.message}`);
    process.exit(1);
  }
}
const ex = explainerMarkup(explainer);

const read = (rel) => readFileSync(`${HERE}${rel}`, 'utf8');
const data = embedJSON(toPageData(content, REPO_ROOT));
const FRONTMATTER = [
  'title: Things people build with the AI API',
  'slug: ai-api-possibilities',
  'topic: wpe-platform',
  'format: slides',
  'status: draft',
].join('\n');

// Function replacers, so "$" in the code text is never read as a replacement pattern.
const page = read('src/template.html')
  .replace('/*{{CSS}}*/', () => read('src/gallery.css'))
  .replace('/*{{JS}}*/', () => read('src/gallery.js'))
  .replace('{{DATA}}', () => data)
  .replace('{{EXPLAINER_CLASS}}', () => ex.cls)
  .replace('{{EXPLAINER_BLURB}}', () => ex.blurb)
  .replace('{{EXPLAINER_VIDEO}}', () => ex.video);

const html = `<!--\n${FRONTMATTER}\n-->\n${page}`;
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, html);

const bytes = Buffer.byteLength(html);
console.log(`Wrote ${outFile} (${(bytes / 1024).toFixed(1)} KB)`);
if (bytes > WARN_BYTES) console.warn(`Warning: the page is ${(bytes / 1024).toFixed(0)} KB, over the 250 KB the Loop has been shown to take.`);
