// Her questions for Chris (2026-12-13): the curious part of knowing someone. When she rewrites her weekly portrait of
// him (portrait.js), the same request also notes 3 to 5 things she'd love to ask: gaps in what she knows (why he
// started something, people he mentions she knows little about, his past, what he hopes for). At most one a day, at
// a relaxed moment (not at work, not tired and terse, not mid-request, no follow-up due), a note next to his
// message invites her to ask it after answering him. His answer is saved by the usual memory pass, and the next
// portrait knows it. Kept in data/questions.json; no extra model requests. The Memory tab lists them.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { activity } from './events.js';

const FILE = path.join(DATA_DIR, 'questions.json');
const DAY = 86_400_000;
const EVERY = DAY; // one question a day at most
const MAX_TRIES = 4; // turns it's offered before it waits for tomorrow
const MAX_OPEN = 8;

const load = () => { try { return { items: [], lastAskedAt: 0, ...JSON.parse(readFileSync(FILE, 'utf8')) }; } catch { return { items: [], lastAskedAt: 0 }; } };
const save = (d) => writeFileSync(FILE, JSON.stringify(d, null, 1));
const STOP = new Set(['what', 'when', 'where', 'which', 'with', 'your', 'you', 'that', 'this', 'have', 'does', 'about', 'there', 'from', 'were', 'would', 'like', 'ever', 'been', 'into', 'them', 'they', 'their', 'chris']);
const keyWords = (s) => [...new Set(String(s).toLowerCase().match(/[a-z']{4,}/g) ?? [])].filter((w) => !STOP.has(w));
const overlap = (a, b) => { const x = keyWords(a), y = new Set(keyWords(b)); return x.length ? x.filter((w) => y.has(w)).length / x.length : 0; };

// The portrait's closing "Questions" section: split it off the page and keep the questions.
export function splitQuestions(page) {
  const m = String(page).match(/\n\s*(#+\s*|\*\*)?questions\b[^\n]*\n([\s\S]*)$/i);
  if (!m) return { page: String(page), questions: [] };
  const questions = m[2].split('\n').map((l) => l.replace(/^\s*([-*•]|\d+[.)])\s*/, '').replace(/\*\*/g, '').trim()).filter((l) => l.endsWith('?') && l.length >= 12 && l.length <= 220).slice(0, 5);
  return { page: String(page).slice(0, m.index).trim(), questions };
}

// New questions from a portrait rewrite: added unless already open or already asked.
export function addQuestions(list) {
  const d = load();
  let added = 0;
  for (const q of list) {
    if (d.items.some((x) => overlap(q, x.q) >= 0.6)) continue;
    d.items.push({ id: d.items.reduce((m, x) => Math.max(m, x.id), 0) + 1, q, at: Date.now(), tries: 0, triedOn: '', asked: 0 });
    added++;
  }
  // too many open: the oldest go
  const open = d.items.filter((x) => !x.asked && !x.dropped);
  for (const x of open.slice(0, Math.max(0, open.length - MAX_OPEN))) x.dropped = Date.now();
  d.items = d.items.filter((x) => !(x.asked || x.dropped) || Date.now() - (x.asked || x.dropped) < 120 * DAY);
  save(d);
  if (added) activity('questions', { message: `❓ ${added} new thing${added > 1 ? 's' : ''} she'd like to ask you` });
  return added;
}

// The question to offer her this turn, or null. moment: { busy, short, followup } from what's going on now.
export function questionFor(text, moment = {}) {
  const d = load();
  if (Date.now() - d.lastAskedAt < EVERY) return null;
  if (moment.busy || moment.short || moment.followup) return null;
  const t = String(text || '').trim();
  // he's asking or telling her to do something: answer that, not the time for her own question
  if (/\?\s*$/.test(t) || /^(can|could|would|will|please|hey lyra,? (can|could)|make|send|play|show|open|find|search|set|remind|add|write|tell me)\b/i.test(t)) return null;
  if (t.split(/\s+/).length < 3) return null;
  const today = new Date().toLocaleDateString('en-CA');
  const q = d.items.find((x) => !x.asked && !x.dropped && !(x.triedOn === today && x.tries >= MAX_TRIES));
  return q || null;
}

export const questionLine = (q) =>
  `Something you've been curious about with Chris: "${q.q}" Only if the moment is relaxed and it fits: answer what he said first, then ask it once, in your own words, as genuine curiosity (not an interview). If he's in the middle of something, skip it; you can ask another day.`;

// After her reply: asked it (a question that shares its key words) or not.
export function afterReply(q, reply) {
  const d = load();
  const x = d.items.find((i) => i.id === q.id);
  if (!x) return;
  const today = new Date().toLocaleDateString('en-CA');
  if (/\?/.test(reply) && overlap(x.q, reply) >= 0.4) {
    x.asked = Date.now();
    d.lastAskedAt = Date.now();
    activity('questions', { message: `❓ Asked you: ${x.q}` });
  } else {
    if (x.triedOn !== today) { x.triedOn = today; x.tries = 0; }
    x.tries++;
  }
  save(d);
}

export const allQuestions = () => load();
export function dropQuestion(id) {
  const d = load();
  const x = d.items.find((i) => i.id === Number(id));
  if (x) { x.dropped = Date.now(); save(d); }
  return { ok: Boolean(x) };
}
