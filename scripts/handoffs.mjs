// Reads the WP Engine AI markers in example code (ADR 0001 Amendment 8).
//   // WP Engine AI <n> [<cap>]: <what WP Engine AI does here>      on the line above a handoff call
//   // WP Engine AI: the request leaves here (<auth>).               on the line above where the request leaves
// The gallery draws each place's route and code badges from these, and the repo tests hold them to the rules.

const HANDOFF = /^\s*\/\/ WP Engine AI (\d+) \[([a-z]+)\]: (.+?)\s*$/;
const EXIT = /^\s*\/\/ WP Engine AI: the request leaves here \((API key|your sign-in|this site's WP Engine connection)\)\.\s*$/;

/** How each credential type authorises the request, as the exit marker says it. */
export const AUTH = { key: 'API key', signin: 'your sign-in', site: "this site's WP Engine connection" };

const linesOf = (text) => text.split(/\r?\n/);

/** The 1-based number of the first non-blank line after index i, or null. */
// The first line after a marker that is neither blank nor another marker, so stacked markers share one call.
function nextCodeLine(lines, i) {
  for (let j = i + 1; j < lines.length; j++) {
    if (lines[j].trim() !== '' && !HANDOFF.test(lines[j]) && !EXIT.test(lines[j])) return j + 1;
  }
  return null;
}

/** Handoff markers in file order: [{ n, cap, text, line, markerLine }]. `line` is the code line the marker is about. */
export function readHandoffs(text) {
  const lines = linesOf(text);
  const out = [];
  lines.forEach((l, i) => {
    const m = HANDOFF.exec(l);
    if (m) out.push({ n: Number(m[1]), cap: m[2], text: m[3], line: nextCodeLine(lines, i), markerLine: i + 1 });
  });
  return out;
}

/** Exit markers: [{ file, line, markerLine, code, auth }]. `code` is the line the request leaves from, trimmed. */
export function readExits(text, file) {
  const lines = linesOf(text);
  const out = [];
  lines.forEach((l, i) => {
    const m = EXIT.exec(l);
    if (!m) return;
    const line = nextCodeLine(lines, i);
    out.push({ file, line, markerLine: i + 1, code: line ? lines[line - 1].trim() : '', auth: m[1] });
  });
  return out;
}

/** Problems with one file's handoffs, each naming the file. Numbers must run 1..k with no repeats; caps must be known. */
export function validateHandoffs(list, caps, file) {
  if (!list.length) return [`${file}: no handoff markers (// WP Engine AI <n> [<cap>]: …)`];
  const errors = [];
  const nums = list.map((h) => h.n);
  const repeated = [...new Set(nums.filter((n, i) => nums.indexOf(n) !== i))];
  if (repeated.length) errors.push(`${file}: handoff numbers repeat: ${repeated.join(', ')}`);
  const want = Array.from({ length: new Set(nums).size }, (_, i) => i + 1);
  const have = [...new Set(nums)].sort((a, b) => a - b);
  if (have.join() !== want.join()) errors.push(`${file}: handoff numbers must run 1..${want.length}, found ${have.join(', ')}`);
  for (const h of list) if (!caps.includes(h.cap)) errors.push(`${file}: handoff ${h.n} has unknown capability "${h.cap}"`);
  return errors;
}
