import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * For each place a possibility builds, return the code text to show.
 * A repo file wins; otherwise the illustrative text from the content file.
 */
export function inlineCode(possibility, repoRoot) {
  const code = possibility.code ?? {};
  const illustrative = possibility.illustrative ?? {};
  const places = [...new Set([...(possibility.places ?? []), ...Object.keys(code), ...Object.keys(illustrative)])];
  const out = {};
  for (const place of places) {
    if (code[place]) {
      out[place] = { text: readFileSync(join(repoRoot, code[place]), 'utf8'), illustrative: false, path: code[place] };
    } else if (illustrative[place] !== undefined) {
      out[place] = { text: illustrative[place], illustrative: true };
    }
  }
  return out;
}

/** The data the page embeds: shared lists plus each possibility with its code resolved. */
export function toPageData(content, repoRoot) {
  return {
    shared: content.shared,
    possibilities: content.possibilities.map((p) => {
      const { illustrative: _illustrative, ...rest } = p;
      return { ...rest, code: inlineCode(p, repoRoot) };
    }),
  };
}

/** JSON that is safe inside <script type="application/json">. */
export function embedJSON(data) {
  return JSON.stringify(data)
    .replace(/&/g, '\\u0026')
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
