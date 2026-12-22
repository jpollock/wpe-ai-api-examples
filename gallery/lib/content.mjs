import { readFileSync } from 'node:fs';

export const ORDER = ['alt', 'gaps', 'tester', 'recording', 'slack', 'brain', 'campaign'];
const STATUSES = ['Buildable', 'Exists', 'Needs a check'];
const REQUIRED = ['id', 'repoDir', 'title', 'short', 'say', 'who', 'places', 'creds', 'credBy', 'caps', 'status', 'walls', 'ifAsk', 'agentic', 'code', 'illustrative', 'demo'];

export function loadContent(dir = new URL('../content/', import.meta.url)) {
  const base = dir instanceof URL ? dir : new URL(`file://${String(dir).replace(/\/?$/, '/')}`);
  const read = (rel) => JSON.parse(readFileSync(new URL(rel, base), 'utf8'));
  const shared = read('shared.json');
  const possibilities = ORDER.map((id) => read(`possibilities/${id}.json`));
  return { shared, possibilities };
}

export function validate(content) {
  const errors = [];
  for (const p of content.possibilities) {
    const f = `possibilities/${p.id}.json`;
    for (const k of REQUIRED) {
      if (p[k] === undefined || p[k] === null || p[k] === '') errors.push(`${f}: missing field "${k}"`);
    }
    if (p.status !== undefined && !STATUSES.includes(p.status)) {
      errors.push(`${f}: field "status" must be one of ${STATUSES.join(', ')}`);
    }
    for (const [place, path] of Object.entries(p.code ?? {})) {
      if (typeof path !== 'string' || path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.split(/[\\/]/).includes('..')) {
        errors.push(`${f}: field "code" path for place "${place}" must be relative to the repo and contain no ".."`);
      }
    }
    for (const place of p.places ?? []) {
      if (!p.code?.[place] && !p.illustrative?.[place]) {
        errors.push(`${f}: field "code" or "illustrative" needed for place "${place}"`);
      }
    }
    (p.demo ?? []).forEach((frame, i) => {
      if (frame.surface === 'term' && /^<span class="p">\$<\/span>/.test(frame.beats?.[0] ?? '') && !frame.runs) {
        errors.push(`${f}: field "runs" missing on demo frame ${i + 1}`);
      }
    });
  }
  // ADR 0001 Amendment 7: the Start here possibility must exist.
  if (content.shared && !content.possibilities.some((p) => p.id === content.shared.START_HERE)) {
    errors.push('shared.json: field "START_HERE" must name a possibility');
  }
  if (content.shared) {
    const without = content.shared.WITHOUT || {};
    for (const key of [...Object.keys(content.shared.CAPS || {}), 'site']) {
      if (typeof without[key] !== 'string' || !without[key]) errors.push(`shared.json: field "WITHOUT" is missing "${key}"`);
    }
  }
  return errors;
}
