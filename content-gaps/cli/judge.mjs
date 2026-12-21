// Did the site really answer? Knowledge base search always returns something, and bots hedge in many ways,
// so a second model decides. Lifted from the unpublished agency console's server/judge.ts at ac3044d.
import { chat } from './wpengine.mjs';

export const JUDGE_MODEL = 'anthropic/claude-sonnet-5-5';

const FALLBACK = { verdict: 'partial', reason: "Couldn't classify" };

const SYSTEM = `You review a website chatbot's answer for a web agency. The chatbot may only use the site's own content.
Decide whether the site's content actually answered the visitor's question:
- "answered": the site's content gives the visitor what they asked for.
- "partial": the site touches the topic but leaves out what the visitor needed (a price, a policy, terms, a yes/no).
- "gap": the site doesn't cover it; the bot had to say it couldn't find it or answered something else.
For "partial" and "gap", suggest ONE page the agency could add to the site: a clear title and 3-5 outline bullets. Ground the bullets in what the site already says where possible; never invent facts, prices or policies (write "[confirm with client]" for anything unknown).
Reply with JSON only: {"verdict": "...", "reason": "<one short sentence, plain English>", "suggested_page": {"title": "...", "outline": ["..."]}} (omit suggested_page when answered).`;

function extractJson(raw) {
  const fenced = String(raw).match(/```(?:json)?\s*([\s\S]*?)```/);
  const text = (fenced ? fenced[1] : String(raw)).trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  return JSON.parse(start >= 0 && end > start ? text.slice(start, end + 1) : text);
}

// The model's reply as { verdict, reason, page? }. Anything it can't read becomes a "partial" the agency can look at.
export function parseVerdict(raw) {
  let json;
  try { json = extractJson(raw); } catch { return { ...FALLBACK }; }
  if (!json || !['answered', 'partial', 'gap'].includes(json.verdict)) return { ...FALLBACK };
  const out = { verdict: json.verdict, reason: String(json.reason ?? '') };
  const page = json.suggested_page;
  if (page && typeof page.title === 'string' && Array.isArray(page.outline)) out.page = { title: page.title, outline: page.outline.map(String) };
  return out;
}

export async function judgeAnswer({ site, question, answer, searches = [] }) {
  try {
    const reply = await chat(JUDGE_MODEL, SYSTEM,
      `Site: ${site}\nVisitor question: ${question}\n\nChatbot answer:\n${answer}\n\nWhat the bot searched the site for:\n${searches.join('\n') || '(nothing)'}`);
    const out = parseVerdict(reply);
    if (out.reason === FALLBACK.reason) console.error(`The judge's reply could not be read for: ${question}`);
    return out;
  } catch (error) {
    console.error(`The judge failed on "${question}": ${String(error.message ?? error).slice(0, 200)}`);
    return { ...FALLBACK };
  }
}
