// What lands with Chris (2026-12-13): she learns which of her replies work for him from how he answers them. Every
// reply of hers in the last 8 weeks is paired with what he said next (within 30 minutes, same conversation), and that
// answer is scored by simple rules, no model and no requests:
//   + he laughed (haha, lol, 😂), praised it (love that, exactly, good one), or said a lot more than he usually does
//   - he corrected her, said it was too long or to stop, was confused (huh? what do you mean), or answered a long
//     reply with a flat "ok"
// Then her replies are grouped by what they were like (short or long, ending in a question, giving advice, a list,
// checking on how he feels) and where a kind does clearly better or worse than her average, that's a lesson. The
// lessons are one line in her prompt when he talks, go into her weekly portrait, and show on the Memory tab.
import { config } from './config.js';
import { conversationsOf } from './memory.js';

const HOUR = 3_600_000;
const WINDOW = 56 * 24 * HOUR;
const ANSWER_WITHIN = 30 * 60_000;
const MIN_PAIRS = 100; // fewer than this and there's nothing to learn yet
const MIN_GROUP = 15; // a kind of reply needs this many examples to say anything
const GAP = 0.25; // and must be this far from her average reaction score
let cache = { at: 0, r: null };

const words = (t) => (String(t).match(/[\p{L}\p{N}']+/gu) || []).length;
const isThought = (m) => /^\(thinking to myself/i.test(String(m.content));

const LAUGH = /\b(ha(ha)+|he(he)+|lol+|lmao|rofl|that'?s (so )?funny|you'?re funny|cracking me up|dying)\b|😂|🤣|😆|😹/i;
const PRAISE = /\b(love (that|it|this|you)|i like (that|it)|exactly|perfect|good one|nice one|so true|well said|that'?s (great|amazing|brilliant|beautiful|sweet|cute)|you get me|thank you|thanks|cheers|awesome|brilliant|beautiful)\b|❤️|🥰|😍|👍/i;
const CORRECTED = /\b(that'?s (not right|wrong|not true|not how)|you('re| are) wrong|you got (it|that) wrong|no,? (that'?s|it'?s) not|incorrect|wrong again|that'?s false|you'?re making (it|that|stuff) up|not what i (said|asked)|i didn'?t (say|ask))\b/i;
// aimed at her (2026-12-13: the loose version caught 'I know', 'chill a bit', 'good enough' in ordinary talk)
const TOO_MUCH = /\b(you (keep|always) (saying|repeating|asking|telling|bringing)|you('re| are) repeating|stop asking|that'?s too (long|much)|(way )?too long[.!]*$|shorter,? please|keep it short(er)?|stop talking|you said that already)\b/i;
const TOO_MUCH_SHORT = /\b(stop (it|that)|enough|calm down|not again|again\?|tl;?dr|shut up)\b/i; // only when that's nearly all he said
const CONFUSED = /^\s*(huh|what\??|wh?at do you mean|what are you (on about|talking about)|i don'?t (get|understand) (it|that|you)|eh\??|\?+)\s*[.!?]*\s*$/i;
const FLAT = /^\s*(ok(ay)?|k|kk|sure|mhm|mm+|fine|right|cool|yeah|yep|whatever|if you say so)\s*[.!]*\s*$/i;

// how one answer of his scores her reply before it
function score(answer, reply, usual) {
  const a = String(answer);
  let s = 0;
  const tags = [];
  if (LAUGH.test(a)) { s += 2; tags.push('laughed'); }
  if (PRAISE.test(a)) { s += 1.5; tags.push('liked it'); }
  if (CORRECTED.test(a)) { s -= 2; tags.push('corrected'); }
  if (TOO_MUCH.test(a) || (words(a) <= 6 && TOO_MUCH_SHORT.test(a))) { s -= 2; tags.push('too much'); }
  if (CONFUSED.test(a)) { s -= 1; tags.push('confused'); }
  const n = words(a);
  if (FLAT.test(a) && words(reply) >= 40) { s -= 1; tags.push('flat'); }
  if (usual && n >= usual * 2 && n >= 12) { s += 1; tags.push('opened up'); }
  return { s, tags };
}

// what her reply was like
const KINDS = {
  short: { label: 'short replies (under 25 words)', test: (r) => words(r) < 25 },
  medium: { label: 'medium replies (25 to 70 words)', test: (r) => words(r) >= 25 && words(r) <= 70 },
  long: { label: 'long replies (over 70 words)', test: (r) => words(r) > 70 },
  question: { label: 'ending with a question', test: (r) => /\?\s*["”’)]*\s*$/.test(r) },
  advice: { label: 'giving advice or reminders (you should, try, drink water, get some sleep)', test: (r) => /\b(you should|you need to|you could try|try (to|and)|make sure|don'?t forget|remember to|drink (some )?water|get some (sleep|rest)|go to (bed|sleep)|take a break|eat something)\b/i.test(r) },
  feelings: { label: 'asking how he feels (are you okay, how are you feeling)', test: (r) => /\b(are you (ok(ay)?|alright|feeling)|how are you (feeling|holding up|doing)|how do you feel|you (ok|okay)\?)/i.test(r) },
  list: { label: 'lists and bullet points', test: (r) => (String(r).match(/^\s*([-*•]|\d+[.)])\s/gm) || []).length >= 3 },
  playful: { label: 'teasing and playful lines', test: (r) => /\b(admit it|nice try|bold of you|i'?ll allow it|you wish|careful|show-?off|smooth|dramatic|cheeky)\b|😏|😜|😉/i.test(r) },
};

export function reactions() {
  if (cache.r && Date.now() - cache.at < 6 * HOUR) return cache.r;
  const ids = new Set(config.ownerIds || []);
  const rows = conversationsOf([...ids], Date.now() - WINDOW);
  // his usual length, for "opened up"
  const his = rows.filter((m) => m.role === 'user' && ids.has(m.user_id)).map((m) => words(m.content)).filter(Boolean).sort((a, b) => a - b);
  const usual = his.length ? his[Math.floor(his.length / 2)] : 0;
  const pairs = [];
  for (let i = 0; i < rows.length - 1; i++) {
    const m = rows[i];
    if (m.role !== 'assistant' || (m.name && m.name !== config.botName) || isThought(m)) continue;
    // his answer: everything he says before she speaks again (in a call it comes in pieces), skipping others' lines
    const parts = [];
    for (let j = i + 1; j < rows.length && rows[j].conversation === m.conversation && rows[j].role !== 'assistant'; j++) {
      const n = rows[j];
      if (n.created_at - m.created_at > ANSWER_WITHIN || (parts.length && n.created_at - parts[0].created_at > 3 * 60_000)) break;
      if (ids.has(n.user_id)) parts.push(n);
    }
    if (!parts.length) continue;
    pairs.push({ reply: m.content, ...score(parts.map((p) => p.content).join(' '), m.content, usual), at: m.created_at });
  }
  if (pairs.length < MIN_PAIRS) return (cache = { at: Date.now(), r: { enough: false, pairs: pairs.length } }).r;
  const avg = pairs.reduce((a, p) => a + p.s, 0) / pairs.length;
  const count = (tag) => pairs.filter((p) => p.tags.includes(tag)).length;
  const groups = Object.entries(KINDS).map(([key, k]) => {
    const g = pairs.filter((p) => k.test(p.reply));
    const mean = g.length ? g.reduce((a, p) => a + p.s, 0) / g.length : 0;
    const laughs = g.filter((p) => p.tags.includes('laughed')).length;
    const bad = g.filter((p) => p.s < 0).length;
    return { key, label: k.label, n: g.length, score: Math.round(mean * 100) / 100, laughRate: g.length ? Math.round((laughs / g.length) * 100) : 0, badRate: g.length ? Math.round((bad / g.length) * 100) : 0 };
  });
  const lessons = [];
  const badAvg = (pairs.filter((p) => p.s < 0).length / pairs.length) * 100;
  for (const g of groups) {
    if (g.n < MIN_GROUP) continue;
    // annoys him clearly more often than the rest, even if the average hides it
    if (g.badRate >= 8 && g.badRate >= badAvg * 2.5) { lessons.push({ good: false, key: g.key, text: `${g.label} put him off more often than anything else; keep to them only when he asks for detail`, g }); continue; }
    if (g.score >= avg + GAP) lessons.push({ good: true, key: g.key, text: `${g.label} tend to land well with him`, g });
    else if (g.score <= avg - GAP) lessons.push({ good: false, key: g.key, text: `${g.label} tend to fall flat or annoy him; do less of that`, g });
  }
  const r = {
    enough: true,
    pairs: pairs.length,
    average: Math.round(avg * 100) / 100,
    laughed: count('laughed'),
    liked: count('liked it'),
    corrected: count('corrected'),
    tooMuch: count('too much'),
    flat: count('flat'),
    groups,
    // her latest replies he laughed at or loved, for her weekly portrait (what lights him up, how to be with him)
    highlights: pairs.filter((p) => p.tags.includes('laughed') || p.tags.includes('liked it')).slice(-10).map((p) => ({ reply: String(p.reply).replace(/\s+/g, ' ').slice(0, 200), how: p.tags.filter((t) => t === 'laughed' || t === 'liked it').join(', '), at: p.at })),
    lessons: lessons.sort((a, b) => Math.abs(b.g.score - avg) - Math.abs(a.g.score - avg)).slice(0, 4).map(({ good, key, text }) => ({ good, key, text })),
  };
  cache = { at: Date.now(), r };
  return r;
}

// The line for her prompt when he's talking (empty until there's something to say).
export function reactionLine() {
  const r = reactions();
  if (!r.enough || !r.lessons.length) return '';
  return `What lands with Chris, learned from how he's reacted to you over the last weeks: ${r.lessons.map((l) => l.text).join('; ')}. Lean into what works; never mention that you've noticed this.`;
}
