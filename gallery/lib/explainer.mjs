import { readFileSync } from 'node:fs';

// ADR 0001 Amendment 9. The deck host decodes entity text inside its frame, so values that
// would need escaping are refused rather than escaped.
const URL_OK = /^(\/(?!\/)|https:\/\/|http:\/\/(localhost|127\.0\.0\.1):\d+(\/|$))/;
const URL_BAD_CHARS = /[\s"'<>&]/;
const TEXT_BAD_CHARS = /[<>&]/;
const LENGTH_OK = /^\d{1,2}:[0-5]\d$/;

/**
 * Read and check the explainer settings file named by GALLERY_EXPLAINER.
 * Returns { video, captions, poster, length, blurb, note? }; throws naming the bad field.
 */
export function readExplainer(path) {
  let s;
  try {
    s = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`can't read ${path}: ${e.message}`);
  }
  const fail = (field, why) => {
    throw new Error(`"${field}" ${why}`);
  };
  for (const field of ['video', 'captions', 'poster', 'length', 'blurb']) {
    if (typeof s[field] !== 'string' || !s[field].trim()) fail(field, 'is required');
  }
  if (s.note !== undefined && (typeof s.note !== 'string' || !s.note.trim())) fail('note', 'must be a non-empty string when given');
  for (const field of ['video', 'captions', 'poster']) {
    if (!URL_OK.test(s[field])) fail(field, 'must start with /, https:// or http://localhost:<port> (or 127.0.0.1)');
    if (URL_BAD_CHARS.test(s[field])) fail(field, 'must not contain spaces, quotes, <, > or &');
  }
  if (!LENGTH_OK.test(s.length)) fail('length', 'must be m:ss, for example 2:56');
  for (const field of ['blurb', 'note', 'length']) {
    if (s[field] !== undefined && TEXT_BAD_CHARS.test(s[field])) fail(field, 'must not contain <, > or &');
  }
  const out = { video: s.video, captions: s.captions, poster: s.poster, length: s.length, blurb: s.blurb };
  if (s.note !== undefined) out.note = s.note;
  return out;
}

/** The markup the template's placeholders take. Empty strings when there is no explainer. */
export function explainerMarkup(s) {
  if (!s) return { cls: '', blurb: '', video: '' };
  const note = s.note ? `<br><span class="explainer-note">${s.note}</span>` : '';
  return {
    cls: ' explainer',
    blurb: `<p class="explainer-blurb">${s.blurb}</p>`,
    video:
      `<figure class="explainer-video">` +
      `<video controls preload="metadata" playsinline poster="${s.poster}">` +
      `<source src="${s.video}" type="video/mp4">` +
      `<track kind="captions" srclang="en" label="English" src="${s.captions}" default>` +
      `</video>` +
      `<figcaption>${s.length} · captions on${note}</figcaption>` +
      `</figure>`,
  };
}
