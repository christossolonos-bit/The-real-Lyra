// Chris's rhythms (2026-12-13): when and how he usually talks to her, learned by counting his own messages (no model,
// no requests), so she can read the room before he says anything. From the last 8 weeks:
//   - the hours he's usually around, and which days are quiet;
//   - voice or text, and how much he usually says;
//   - how much he says after a work shift (daily.js shifts) compared with other times.
// And right now: is this his usual time, and is he saying much less than usual (tired, busy, on his phone)?
// It's one short line in her prompt when he talks, and the Memory tab shows the same numbers.
import { config } from './config.js';
import { messagesBy } from './memory.js';
import { shiftsBetween } from './daily.js';

const HOUR = 3_600_000;
const WINDOW = 56 * 24 * HOUR; // 8 weeks
const SESSION_GAP = 45 * 60_000; // a quiet gap this long starts a new sitting
const MIN_MESSAGES = 150; // below this the counts say little
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
let cache = { at: 0, r: null };

const words = (t) => (String(t).match(/[\p{L}\p{N}']+/gu) || []).length;
const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const isVoice = (m) => String(m.conversation).startsWith('voice:');
const clock = (h) => (h === 0 ? 'midnight' : h === 12 ? 'noon' : `${h % 12} ${h < 12 ? 'am' : 'pm'}`);

// When each shift ends (shifts past midnight end the next day), for "after work".
function shiftEnds() {
  try {
    return shiftsBetween('0000-00-00', '9999-12-31').map((s) => {
      const start = new Date(`${s.date}T${s.start}`).getTime();
      let end = new Date(`${s.date}T${s.end}`).getTime();
      if (end <= start) end += 24 * HOUR;
      return end;
    }).filter(Number.isFinite);
  } catch { return []; }
}
const afterShift = (ts, ends) => ends.some((e) => ts >= e && ts - e < 6 * HOUR);

// The smallest run of consecutive hours (wrapping past midnight) holding 70% of his messages: "9 pm to 2 am".
function usualHours(hist) {
  const total = hist.reduce((a, b) => a + b, 0);
  let best = null;
  for (let len = 1; len <= 24 && !best; len++) {
    for (let start = 0; start < 24; start++) {
      let n = 0;
      for (let i = 0; i < len; i++) n += hist[(start + i) % 24];
      if (n >= total * 0.7 && (!best || n > best.n)) best = { start, len, n };
    }
  }
  return best ? { from: best.start, to: (best.start + best.len) % 24, len: best.len } : null;
}
const inWindow = (h, w) => w && (w.from < w.to ? h >= w.from && h < w.to : h >= w.from || h < w.to);

export function rhythms() {
  if (cache.r && Date.now() - cache.at < HOUR) return cache.r;
  const ids = config.ownerIds || [];
  const msgs = messagesBy(ids, Date.now() - WINDOW);
  if (msgs.length < MIN_MESSAGES) return (cache = { at: Date.now(), r: { enough: false, messages: msgs.length } }).r;

  const hist = Array(24).fill(0);
  const dayCount = Array(7).fill(0); // messages per weekday
  const dates = new Set();
  const dayDates = Array.from({ length: 7 }, () => new Set()); // which calendar days of each weekday he showed up
  const ends = shiftEnds();
  const len = { voice: [], text: [], voiceAfter: [], textAfter: [] };
  for (const m of msgs) {
    const d = new Date(m.created_at);
    hist[d.getHours()]++;
    dayCount[d.getDay()]++;
    const key = d.toLocaleDateString('en-CA');
    dates.add(key);
    dayDates[d.getDay()].add(key);
    const n = words(m.content);
    if (!n) continue;
    const mode = isVoice(m) ? 'voice' : 'text';
    len[mode].push(n);
    if (ends.length && afterShift(m.created_at, ends)) len[`${mode}After`].push(n);
  }
  const weeks = Math.max(1, (Date.now() - msgs[0].created_at) / (7 * 24 * HOUR));
  const hours = usualHours(hist);
  // a weekday is quiet when he shows up on it less than half as often as on an average day
  const showRate = dayDates.map((s) => s.size / weeks);
  const avgRate = showRate.reduce((a, b) => a + b, 0) / 7;
  const quiet = weeks >= 3 ? DAYS.filter((_, i) => showRate[i] < avgRate * 0.5) : [];
  const voiceShare = len.voice.length / Math.max(1, len.voice.length + len.text.length);
  const r = {
    enough: true,
    messages: msgs.length,
    weeks: Math.round(weeks * 10) / 10,
    daysTalked: dates.size,
    hours,
    hist,
    quiet,
    voiceShare: Math.round(voiceShare * 100),
    words: { voice: median(len.voice), text: median(len.text) },
    afterShift: {
      voice: len.voiceAfter.length >= 20 ? median(len.voiceAfter) : null,
      text: len.textAfter.length >= 20 ? median(len.textAfter) : null,
    },
  };
  cache = { at: Date.now(), r };
  return r;
}

// Right now, from his last few messages in this sitting: is it his usual time, and is he saying much less than usual?
// current: what he just said (not saved yet while she answers it), with voice true/false
export function rightNow(r = rhythms(), current = null) {
  if (!r.enough) return null;
  const recent = messagesBy(config.ownerIds || [], Date.now() - 3 * HOUR);
  if (current?.text) recent.push({ content: current.text, created_at: Date.now(), conversation: current.voice ? 'voice:' : 'text:' });
  const sitting = [];
  for (let i = recent.length - 1; i >= 0; i--) {
    if (sitting.length && sitting[0].created_at - recent[i].created_at > SESSION_GAP) break;
    sitting.unshift(recent[i]);
  }
  const last = sitting.slice(-5);
  const mode = last.length && isVoice(last.at(-1)) ? 'voice' : 'text';
  const usual = r.words[mode];
  const now = median(last.map((m) => words(m.content)).filter(Boolean));
  const h = new Date().getHours();
  return {
    usualTime: r.hours ? inWindow(h, r.hours) : null,
    rareHour: r.hist[h] < r.messages * 0.01,
    quietDay: r.quiet.includes(DAYS[new Date().getDay()]),
    short: last.length >= 3 && usual >= 6 && now <= usual * 0.5,
    long: last.length >= 3 && usual > 0 && now >= usual * 2.5 && now >= 15,
    mode,
    now,
    usual,
  };
}

// The line for her prompt when he's talking (empty until there's enough to go on).
export function rhythmLine(current = null) {
  const r = rhythms();
  if (!r.enough) return '';
  const n = rightNow(r, current);
  const habits = [
    r.hours && `he's usually around ${clock(r.hours.from)} to ${clock(r.hours.to)}`,
    r.quiet.length && `${r.quiet.join(' and ')} ${r.quiet.length > 1 ? 'are' : 'is'} usually quiet`,
    r.voiceShare >= 70 ? 'he mostly talks to you by voice' : r.voiceShare <= 30 ? 'he mostly writes' : '',
    r.words.voice && `he usually says about ${r.words.voice} words a time by voice${r.afterShift.voice && r.afterShift.voice <= r.words.voice * 0.7 ? `, fewer (about ${r.afterShift.voice}) after a shift` : ''}`,
  ].filter(Boolean);
  const now = n && [
    n.rareHour ? "this is an unusual hour for him to be here; notice it gently (can't sleep? up early?) if it fits" : n.usualTime ? 'this is his usual time' : '',
    n.quietDay && !n.rareHour ? 'and it\'s normally a quiet day for him' : '',
    n.short ? `his last few messages are much shorter than usual (about ${n.now} words against his usual ${n.usual}): he may be tired, busy or not in the mood, so keep yours short and easy` : '',
    n.long ? `he's saying a lot more than usual right now (about ${n.now} words a time): he's into it, so give him room and follow his lead` : '',
  ].filter(Boolean);
  return `How Chris usually is with you (from ${r.weeks} weeks of talking): ${habits.join('; ')}.` +
    (now?.length ? ` Right now: ${now.join('; ')}.` : '') +
    ` Let this shape how you answer; never quote these numbers or say you track them.`;
}
