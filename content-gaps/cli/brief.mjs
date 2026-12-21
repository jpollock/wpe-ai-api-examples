// The monthly brief an agency sends a client, and the file the owner's page reads.
// Lifted from the unpublished agency console's server/brief.ts and server/handoff.mjs at ac3044d.
import { createHash } from 'node:crypto';

export const UNCHECKED = "Couldn't check this one";

// A stable id for a question on a site, whatever its case or spacing.
export function questionId(site, question) {
  const normalized = `${site.trim().toLowerCase()}\n${question.trim().toLowerCase().replace(/\s+/g, ' ')}`;
  return 'q-' + createHash('sha1').update(normalized).digest('hex').slice(0, 10);
}

function section(heading, label, items) {
  if (!items.length) return [];
  return [`### ${heading}`, '', ...items.flatMap((i) => [
    `#### ${i.question}`, i.reason,
    ...(i.page ? [`**${label}:** ${i.page.title}`, ...i.page.outline.map((b) => `- ${b}`)] : []),
    '',
  ])];
}

// items: [{ site, question, verdict, reason, page? }]. Returns Markdown.
export function buildBrief(items, month) {
  const [year, number] = month.split('-').map(Number);
  const monthName = new Date(Date.UTC(year, number - 1, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
  const unchecked = items.filter((i) => i.reason === UNCHECKED);
  const checked = items.filter((i) => i.reason !== UNCHECKED);
  const open = checked.filter((i) => i.verdict !== 'answered');
  const lines = [
    "# What visitors ask that your sites can't answer",
    `${monthName} ${year} · ${checked.length} questions checked · ${open.length} without a full answer` + (unchecked.length ? ` · ${unchecked.length} couldn't be checked` : ''),
    '',
    'Counts vary between runs and are estimates.',
    '',
  ];
  for (const site of [...new Set(items.map((i) => i.site))]) {
    const mine = checked.filter((i) => i.site === site);
    lines.push(`## ${site}`, '');
    if (mine.length && !mine.some((i) => i.verdict !== 'answered')) lines.push('Every question was answered from the site.', '');
    lines.push(
      ...section('Not covered', 'Page to write', mine.filter((i) => i.verdict === 'gap')),
      ...section('Partly covered', 'Page to improve', mine.filter((i) => i.verdict === 'partial')),
    );
  }
  return lines.join('\n');
}

// What the owner's page reads: only the questions the site can't answer at all.
export function toHandoff(items, now = new Date()) {
  return {
    sentAt: now.toISOString(),
    items: items.filter((i) => i.verdict === 'gap' && i.reason !== UNCHECKED).map((i) => ({
      id: questionId(i.site, i.question),
      site: i.site,
      question: i.question,
      verdict: 'gap',
      reason: i.reason,
      ...(i.page ? { suggestedPage: i.page } : {}),
    })),
  };
}

// Running a month again keeps what the owner already answered, with its answer.
export function mergeHandoff(previous, next) {
  const answered = new Map((previous?.items ?? []).filter((i) => i.answer).map((i) => [i.id, i]));
  const ids = new Set(next.items.map((i) => i.id));
  return {
    ...next,
    items: [...answered.values()].filter((i) => !ids.has(i.id)).concat(next.items.map((i) => answered.get(i.id) ?? i)),
  };
}
