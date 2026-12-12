// Follow-ups (2026-12-13): the "how did it go?" part of knowing someone. When a person mentions something
// still ahead of them (an interview, a long shift, a build they're stuck on, a trip), the after-reply memory pass
// (companion.js reflect) notes it as an open loop with a time when it'll have happened. Once that time has passed,
// the next time they talk to her she's asked to check in on it, briefly and once. If they tell her how it went
// first, the same pass closes it. Kept in data/followups.json; no extra model requests.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { activity } from './events.js';
import { parseWhen } from './personal.js';
import { momentLabel } from './time.js';

const FILE = path.join(DATA_DIR, 'followups.json');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const STALE = 7 * DAY; // past this after it happened, asking would be odd
const MAX_TRIES = 3; // turns it's offered to her before she's let off asking
const MAX_OPEN = 30;

const load = () => { try { return { items: [], ...JSON.parse(readFileSync(FILE, 'utf8')) }; } catch { return { items: [] }; } };
const save = (d) => writeFileSync(FILE, JSON.stringify(d, null, 1));
const words = (s) => new Set(String(s).toLowerCase().match(/[a-z']{4,}/g) ?? []);
const STOP = new Set(['chris', 'about', 'after', 'going', 'have', 'that', 'this', 'with', 'what', 'went', 'will', 'from', 'their', 'there', 'they', 'today', 'tomorrow', 'tonight', 'week', 'next', 'later']);

function overlap(a, b) {
  const x = [...words(a)].filter((w) => !STOP.has(w)), y = words(b);
  if (!x.length) return 0;
  return x.filter((w) => y.has(w)).length / x.length;
}

// The prompt part for the memory pass: what counts as an open loop, and which open ones exist (so it can close them).
export function followupTask(userId, name) {
  const open = openFor(userId);
  return (
    `"followups": things ${name} mentioned that are still AHEAD of them and that a friend would ask about afterwards: an interview, an exam, a doctor's visit, a long or hard shift, a trip, a meeting, a date, a build or bug they're stuck on, a delivery they're waiting for. ` +
    `Each is {"what": "<short sentence starting with ${name}, e.g. '${name} has a job interview'>", "when": "<when it will be over, as a local date-time YYYY-MM-DDTHH:MM, or 'in N hours' / 'in N days'; your best guess from what they said, using today's date below>", "ask": "<the short, warm question to ask afterwards, e.g. 'How did the interview go?'>"}. ` +
    `Only real upcoming things they told us about themselves, not routine ones they do every day, not things already over, not wishes. Usually an empty list.\n` +
    `"closed": ids of these open follow-ups that the latest exchange shows are now answered (they said how it went, or it was cancelled): ` +
    (open.length ? open.map((f) => `#${f.id} ${f.what}`).join('; ') : '(none open)') + `. Empty list if none.`
  );
}

// Saves what the memory pass found and closes what it says is answered. Returns how many were added.
export function fileFollowups(userId, name, found, closed) {
  const d = load();
  const now = Date.now();
  let added = 0;
  for (const id of Array.isArray(closed) ? closed : []) {
    const f = d.items.find((x) => x.id === Number(String(id).replace('#', '')) && x.userId === userId && !x.done);
    if (f) { f.done = now; f.how = 'he told her'; activity('followup', { message: `🔁 Follow-up closed: ${f.what}` }); }
  }
  for (const item of Array.isArray(found) ? found.slice(0, 3) : []) {
    const what = String(item?.what || '').trim().slice(0, 200);
    if (what.length < 8) continue;
    let due = parseWhen(item?.when, now);
    if (!due || due < now - DAY) continue; // unreadable, or already well over
    due = Math.max(due, now + HOUR); // never "how did it go" a minute later
    if (d.items.some((x) => x.userId === userId && !x.done && overlap(what, x.what) >= 0.6)) continue; // already noted
    const id = d.items.reduce((m, x) => Math.max(m, x.id), 0) + 1;
    d.items.push({ id, userId, name, what, ask: String(item?.ask || '').trim().slice(0, 160), due, said: momentLabel(now), created: now, tries: 0, done: 0 });
    activity('followup', { message: `🔁 Will ask ${name} later: ${what} (after ${new Date(due).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })})` });
    added++;
  }
  // keep the file small: drop old closed ones, and the oldest if too many are open
  d.items = d.items.filter((x) => !x.done || now - x.done < 30 * DAY);
  const open = d.items.filter((x) => !x.done);
  if (open.length > MAX_OPEN) for (const x of open.slice(0, open.length - MAX_OPEN)) x.done = now;
  save(d);
  return added;
}

export const openFor = (userId) => load().items.filter((x) => x.userId === userId && !x.done);

// The one follow-up that's due for this person now (oldest first), or null. Stale ones are let go here.
export function dueFor(userId) {
  const d = load();
  const now = Date.now();
  let changed = false;
  for (const x of d.items) {
    if (x.userId !== userId || x.done) continue;
    if (now - x.due > STALE || x.tries >= MAX_TRIES) { x.done = now; x.how = 'let go'; changed = true; }
  }
  if (changed) save(d);
  return d.items.filter((x) => x.userId === userId && !x.done && x.due <= now).sort((a, b) => a.due - b.due)[0] || null;
}

// The line for her prompt.
export const followupLine = (f) =>
  `Something ${f.name} told you about earlier (${f.said}) should be over by now: ${f.what}. A friend would check in, so ask about it briefly and warmly once, in your own words (like "${f.ask || 'How did it go?'}"), ` +
  `after answering what they said. Skip it this time if they're upset about something else, busy with something urgent, or it would interrupt; it'll keep.`;

// After her reply: if she asked about it, it's done; otherwise it gets offered again next turn (up to MAX_TRIES).
export function afterReply(f, reply) {
  const d = load();
  const x = d.items.find((i) => i.id === f.id);
  if (!x || x.done) return;
  const asked = /\?/.test(reply) && (overlap(x.what, reply) >= 0.34 || (x.ask && overlap(x.ask, reply) >= 0.5));
  if (asked) { x.done = Date.now(); x.how = 'she asked'; activity('followup', { message: `🔁 Asked ${x.name}: ${x.what}` }); }
  else x.tries++;
  save(d);
}

export const allFollowups = () => load().items;
