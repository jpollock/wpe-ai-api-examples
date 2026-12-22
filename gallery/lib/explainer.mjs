import { readFileSync } from 'node:fs';

// ADR 0001 Amendment 9. The deck host decodes entity text inside its frame, so values that
// would need escaping are refused rather than escaped.
const URL_OK = /^(\/(?!\/)|https:\/\/|http:\/\/(localhost|127\.0\.0\.1):\d+(\/|$))/;
const URL_BAD_CHARS = /[\s"'<>&]/;
const TEXT_BAD_CHARS = /[<>&]/;
const LENGTH_OK = /^\d{1,2}:[0-5]\d$/;

/**
 * Read and check the explainer settings file named by GALLERY_EXPLAINER.
 * Returns { video, captions, poster, length, heading, blurb, note? }; throws naming the bad field.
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
  for (const field of ['video', 'captions', 'poster', 'length', 'heading', 'blurb']) {
    if (typeof s[field] !== 'string' || !s[field].trim()) fail(field, 'is required');
  }
  if (s.note !== undefined && (typeof s.note !== 'string' || !s.note.trim())) fail('note', 'must be a non-empty string when given');
  for (const field of ['video', 'captions', 'poster']) {
    if (!URL_OK.test(s[field])) fail(field, 'must start with /, https:// or http://localhost:<port> (or 127.0.0.1)');
    if (URL_BAD_CHARS.test(s[field])) fail(field, 'must not contain spaces, quotes, <, > or &');
  }
  if (!LENGTH_OK.test(s.length)) fail('length', 'must be m:ss, for example 2:56');
  for (const field of ['heading', 'blurb', 'note', 'length']) {
    if (s[field] !== undefined && TEXT_BAD_CHARS.test(s[field])) fail(field, 'must not contain <, > or &');
  }
  const out = { video: s.video, captions: s.captions, poster: s.poster, length: s.length, heading: s.heading, blurb: s.blurb };
  if (s.note !== undefined) out.note = s.note;
  return out;
}

/** The band the template's placeholder takes, between the intro and the tiles. Empty when there is no explainer. */
export function explainerMarkup(s) {
  if (!s) return '';
  const note = s.note ? `<br><span class="explainer-note">${s.note}</span>` : '';
  return (
    `<section class="explainer" aria-labelledby="x-h">` +
    `<div class="explainer-text">` +
    `<h2 id="x-h">${s.heading}</h2>` +
    `<p class="explainer-blurb">${s.blurb}</p>` +
    `<p class="explainer-meta">${s.length} · captions on${note}</p>` +
    `</div>` +
    `<figure class="explainer-video">` +
    `<video controls preload="metadata" playsinline poster="${s.poster}" aria-labelledby="x-h">` +
    `<source src="${s.video}" type="video/mp4">` +
    `<track kind="captions" srclang="en" label="English" src="${s.captions}" default>` +
    `</video>` +
    `</figure>` +
    `</section>`
  );
}
