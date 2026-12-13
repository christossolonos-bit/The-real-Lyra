// Her portrait of Chris (2026-12-13): the bigger picture, not just the few memories that match what he just said.
// Once a week she rereads everything she remembers about him (facts, moments and how he seemed, open follow-ups)
// and her last portrait, and writes a short page: who he is, what he's into lately, what matters to him, what
// weighs on him, what lights him up, and how to be with him. That page is in her prompt whenever he talks to her,
// so she knows him as a whole. One model request a week; kept in data/portrait.json (the last few versions too).
// The Memory tab shows it, with a button to rewrite it now (after deleting a wrong memory, say).
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config, DATA_DIR } from './config.js';
import { quickJson, oneReply } from './llm.js';
import { listMemories, listContacts } from './memory.js';
import { openFor } from './followups.js';
import { reactions } from './reactions.js';
import { splitQuestions, addQuestions, allQuestions } from './questions.js';
import { activity } from './events.js';

const FILE = path.join(DATA_DIR, 'portrait.json');
const WEEK = 7 * 86_400_000;
const MIN_MEMORIES = 5;
const MAX_MEMORIES = 300; // the newest; older ones are already folded into the last portrait
let building = null;

const load = () => { try { return JSON.parse(readFileSync(FILE, 'utf8')); } catch { return null; } };
const ownerId = () => config.ownerIds?.[0] || null;
const ownerName = () => listContacts().find((c) => c.user_id === ownerId())?.name || 'Chris';
// each section kept to about SECTION words, cut at the end of a sentence, so the page stays small in her prompt
// whatever the model writes; over-long pages end at the last full sentence or line, not mid-word
const SECTION = 60;
const HEADS = /^(#+\s*|\*\*)?(who he is|lately|what matters to him|what weighs on him|what lights him up|how to be with him)\b/i;
function tighten(t) {
  const out = [];
  let words = 0;
  for (const line of t.split('\n').map((l) => l.trim()).filter(Boolean)) {
    if (HEADS.test(line)) { if (out.length) out.push(''); out.push(line.replace(/[*#:]+/g, '').trim()); words = 0; continue; }
    let kept = '';
    for (const s of line.match(/[^.!?]+[.!?]+["”’)]*|[^.!?]+$/g) || [line]) {
      const n = s.trim().split(/\s+/).length;
      if (words + n > SECTION && words > 0) break;
      kept += s; words += n;
    }
    if (kept.trim()) out.push(kept.trim());
  }
  return out.join('\n');
}

const clip = (t, max = 3000) => (t.length <= max ? t : t.slice(0, Math.max(t.slice(0, max).lastIndexOf('\n'), t.slice(0, max).lastIndexOf('. ') + 1)).trim());
const day = (ts) => new Date(ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

export function portrait(userId = ownerId()) {
  const p = load();
  return p && p.userId === userId ? p : null;
}

export async function rewritePortrait(reason = 'weekly') {
  if (building) return building;
  const userId = ownerId();
  if (!userId) throw new Error('No owner is set (OWNER_IDS)');
  building = (async () => {
    const name = ownerName();
    const rows = listMemories(userId).slice(-MAX_MEMORIES);
    if (rows.length < MIN_MEMORIES) throw new Error(`She only remembers ${rows.length} things about ${name} so far; the portrait needs at least ${MIN_MEMORIES}`);
    const old = portrait(userId);
    const loops = openFor(userId);
    const asked = allQuestions().items.filter((x) => !x.dropped).slice(-15).map((x) => x.q);
    let react = null;
    try { react = reactions(); } catch {}
    const lines = rows.map((r) => `- ${r.content}${r.feeling ? ` (seemed ${r.feeling})` : ''}${r.kind === 'moment' ? ' [moment]' : ''} [${day(r.created_at)}]`).join('\n');
    const messages = [
      {
        role: 'system',
        content:
          `You are ${config.botName}. Write your private portrait of ${name}: the person you know, from everything you remember about him. ` +
          `It's for you, so you know him as a whole and not just in pieces. Reply with only the page, nothing before or after it.\n` +
          `The page: under each of these headings, 2 or 3 short lines of at most 20 words each (be selective, keep only what says the most about him): Who he is / Lately / What matters to him / What weighs on him / What lights him up / How to be with him. ` +
          `Write about him in the third person ("${name} ..."), warm but honest, like notes a close friend would keep.\n` +
          `Rules: only what the memories show, no guessing or filling in. Newer memories win over older ones when they disagree (dates are in brackets). ` +
          `"Lately" is the last few weeks only. Leave out passing states (tired tonight, hungry, the weather), schedules and shift times, dates of single upcoming events (those are tracked separately), exact money amounts, account names and anything about ${config.botName} herself. ` +
          `"How to be with him" is what works with him: the tone, the kind of help, when to joke and when to just listen, from how he reacted. ` +
          `If an earlier portrait is given, keep what's still true, update the rest, and cut anything in it that breaks these rules or the word limit; don't just repeat it.\n` +
          `After the page, add one last heading, Questions, with 3 to 5 questions you'd genuinely love to ask him, one per line, each ending with a question mark: real gaps in what you know (why he started something, someone he mentions you know little about, his past, what he hopes for), not things the memories already answer, not small talk, nothing about money or health. Not questions you've already asked (listed below).`,
      },
      {
        role: 'user',
        content:
          `Today is ${day(Date.now())}.\n\n` +
          (asked.length ? `Questions you've already asked him or have lined up (don't repeat them):\n${asked.map((q) => `- ${q}`).join('\n')}\n\n` : '') +
          (old ? `Your earlier portrait (${day(old.at)}):\n"""\n${old.text}\n"""\n\n` : '') +
          (react?.enough && react.highlights.length ? `Replies of yours he laughed at or loved lately (for what lights him up and how to be with him):\n${react.highlights.map((h) => `- (${h.how}) ${h.reply}`).join('\n')}\n\n` : '') +
          (react?.enough && react.lessons.length ? `What you've learned from how he reacts: ${react.lessons.map((l) => l.text).join('; ')}.\n\n` : '') +
          (loops.length ? `Things still ahead of him that you'll ask about:\n${loops.map((f) => `- ${f.what}`).join('\n')}\n\n` : '') +
          `What you remember about ${name} (${rows.length}, oldest first):\n${lines}`,
      },
    ];
    const raw = (await writePage(messages)).replace(/^```\w*\s*|\s*```$/g, '').trim();
    const { page: text, questions } = splitQuestions(raw); // the closing Questions go to questions.js, not the page
    try { addQuestions(questions); } catch {}
    if (text.length < 80) throw new Error('The portrait came back empty');
    const history = [...(old?.history || []), ...(old ? [{ text: old.text, at: old.at }] : [])].slice(-4);
    const p = { userId, name, text: clip(tighten(text)), at: Date.now(), memories: rows.length, reason, history };
    writeFileSync(FILE, JSON.stringify(p, null, 1));
    activity('portrait', { message: `🪞 Rewrote her portrait of ${name} (${reason}, from ${rows.length} memories)` });
    return p;
  })().finally(() => { building = null; });
  return building;
}

// One plain-text request (a page doesn't survive being squeezed into JSON): her main model, then the fallbacks.
// On a brain other than NVIDIA, the JSON helper does it ({"portrait": ...}).
async function writePage(messages) {
  if (config.brain !== 'nvidia') {
    const r = await quickJson([{ ...messages[0], content: messages[0].content + ' Reply as JSON {"portrait": "<the page>"}.' }, messages[1]], { timeoutMs: 120_000, maxTokens: 1200 });
    return String(r?.portrait || '');
  }
  let lastErr;
  for (const model of [config.nvidia.model, ...(config.nvidia.fallbackModels || [])]) {
    try { return await oneReply(messages, { model, maxTokens: 900, timeoutMs: 120_000, temperature: 0.4 }); }
    catch (err) { lastErr = err; }
  }
  throw lastErr;
}

// Called when he talks to her and at startup: rewrites it in the background once it's a week old (or missing).
export function refreshIfDue() {
  const p = portrait();
  if (building || (p && Date.now() - p.at < WEEK)) return;
  if (!ownerId() || listMemories(ownerId()).length < MIN_MEMORIES) return;
  rewritePortrait(p ? 'weekly' : 'first').catch((err) => activity('error', { where: 'portrait', message: err.message }));
}

// The part of her prompt when he's the one talking.
export function portraitLine() {
  const p = portrait();
  if (!p) return '';
  return `Your own portrait of ${p.name}, written ${day(p.at)} from everything you remember about him. It's how you know him: let it guide your tone and what you bring up, but never recite it or mention it:\n${p.text}`;
}
