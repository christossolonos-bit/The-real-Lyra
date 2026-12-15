// Routines (2026-12-15, Chris; an idea from Grok Bot): jobs he gives her once that she then does on her own on a
// schedule, like "every Sunday at 8pm, look at my week and send me a short plan" or "every morning at 9, check for
// earthquakes near Cyprus". At the time, the routine runs as a turn of its own (companion.js respond, routine: id) in
// its own conversation (routine:<id>), so it has her tools and remembers its earlier runs, and the result goes to
// him as a Discord DM (index.js). Kept on this PC (data/routines.json), in Cyprus time.
//
// A routine never does anything public or hard to undo by itself (tools.js ROUTINE_BLOCKED): it gets it ready and
// asks him in the message. A run missed by more than 3 hours (the PC was off) is skipped, not caught up.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { activity } from './events.js';
import { logWork } from './worklog.js';
import { clockSaid } from './personal.js';

const FILE = path.join(DATA_DIR, 'routines.json');
const MAX = 20;
const LATE_MS = 3 * 3_600_000;
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const EVERY = ['day', 'weekday', 'weekend', 'week', 'hours', 'once'];

function load() {
  try { return { routines: [], ...JSON.parse(readFileSync(FILE, 'utf8')) }; } catch { return { routines: [] }; }
}
function save(d) { writeFileSync(FILE, JSON.stringify(d, null, 1)); }
const nextId = (list) => list.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;
const stamp = (ts) => new Date(ts).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });
const clock = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''}${h < 12 ? 'am' : 'pm'}`;
};

// "every Sunday at 8pm", in words
export function scheduleText(r) {
  const at = r.time ? ` at ${clock(r.time)}` : '';
  if (r.every === 'hours') return `every ${r.hours === 1 ? 'hour' : `${r.hours} hours`}`;
  if (r.every === 'week') return `every ${r.day[0].toUpperCase()}${r.day.slice(1)}${at}`;
  if (r.every === 'weekday') return `every weekday${at}`;
  if (r.every === 'weekend') return `every Saturday and Sunday${at}`;
  if (r.every === 'once') return `once${at}`;
  return `every day${at}`;
}

// the next time it's due after `from` (Cyprus time: the runtime runs on Europe/Nicosia)
export function nextRun(r, from = Date.now()) {
  if (r.every === 'hours') {
    const step = r.hours * 3_600_000;
    const base = r.created || from;
    return base + Math.max(1, Math.ceil((from - base + 1) / step)) * step;
  }
  const [h, m] = r.time.split(':').map(Number);
  for (let i = 0; i < 9; i++) {
    const d = new Date(from);
    d.setDate(d.getDate() + i);
    d.setHours(h, m, 0, 0);
    if (d.getTime() <= from) continue;
    const dow = d.getDay();
    if (r.every === 'weekday' && (dow === 0 || dow === 6)) continue;
    if (r.every === 'weekend' && dow !== 0 && dow !== 6) continue;
    if (r.every === 'week' && DAYS[dow] !== r.day) continue;
    return d.getTime();
  }
  return null;
}

// he said a clock time ("at 8pm"): the routine's time has to be that time (the same check as reminders)
function timeMismatch(time, userText) {
  const said = clockSaid(userText);
  if (!said) return null;
  let h = Number(said[1]);
  const m = Number(said[2] || 0);
  const ap = (said[3] || '').replace(/\./g, '');
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  if (h > 23 || m > 59) return null;
  const [th, tm] = time.split(':').map(Number);
  const okHour = ap || h > 12 ? th === h : th % 12 === h % 12;
  return okHour && tm === m ? null : `${said[0].trim()}`;
}

// The task and schedule of a routine, checked and set on r (a new one, or one being edited); an error string if wrong
function shape(r, { task = '', every = '', time = '', day = '', hours = 0 }, userText = '') {
  if (!String(task).trim()) return 'Error: say what the routine should do each time (task), in his words.';
  every = String(every || 'day').toLowerCase();
  if (!EVERY.includes(every)) return `Error: every must be one of ${EVERY.join(', ')}.`;
  const next = { task: String(task).trim().slice(0, 500), every, time: undefined, day: undefined, hours: undefined };
  if (every === 'hours') {
    next.hours = Math.round(Number(hours) || 0);
    if (next.hours < 1 || next.hours > 168) return 'Error: hours must be between 1 and 168 (every N hours).';
  } else {
    const t = String(time).trim().match(/^([01]?\d|2[0-3])[:.]([0-5]\d)$/);
    if (!t) return 'Error: time must be a 24-hour Cyprus clock time like 08:00 or 20:30.';
    next.time = `${t[1].padStart(2, '0')}:${t[2]}`;
    const off = timeMismatch(next.time, userText);
    if (off) return `Error: he said "${off}", but time is ${clock(next.time)}. Pass that exact time as 24-hour HH:MM.`;
    if (every === 'week') {
      next.day = String(day).toLowerCase().trim();
      if (!DAYS.includes(next.day)) return 'Error: for every week, say which day (sunday … saturday).';
    }
  }
  Object.assign(r, next);
  if (every === 'hours' && !r.created) r.created = Date.now();
  r.next = nextRun(r);
  return null;
}

function routineTool({ action, task = '', every = '', time = '', day = '', hours = 0, id = 0 }, ctx) {
  const d = load();
  const find = () => d.routines.find((x) => x.id === Number(id));
  if (action === 'add') {
    if (ctx?.routine) return "Error: a routine can't set up another routine.";
    if (d.routines.length >= MAX) return `Error: there are already ${MAX} routines. Remove one first (list shows them).`;
    const r = { id: nextId(d.routines), created: Date.now(), paused: false, runs: 0, by: ctx?.speaker?.name || 'Chris' };
    const bad = shape(r, { task, every, time, day, hours }, ctx?.userText);
    if (bad) return bad;
    d.routines.push(r);
    save(d);
    activity('routine', { message: `Routine #${r.id} set up (${scheduleText(r)}): ${r.task}` });
    return `Routine #${r.id} set up: ${scheduleText(r)} (Cyprus time) you'll "${r.task}" and send him the result by DM. First run: ${stamp(r.next)}. Tell him that in plain words.`;
  }
  if (action === 'list') {
    if (!d.routines.length) return 'No routines set up yet.';
    return d.routines.map((r) => `#${r.id} ${scheduleText(r)}: ${r.task}${r.paused ? ' (paused)' : ` · next ${stamp(r.next)}`}${r.lastRun ? ` · last ran ${stamp(r.lastRun)}${r.lastOk === false ? ' (failed)' : ''}` : ''}`).join('\n');
  }
  const r = find();
  if (!r) return 'Error: no such routine. Use list to see them and their numbers.';
  if (ctx?.routine) return "Error: a routine can't change routines.";
  if (action === 'pause' || action === 'resume') {
    r.paused = action === 'pause';
    if (!r.paused) r.next = nextRun(r);
    save(d);
    return `Routine #${r.id} ${r.paused ? 'paused' : `back on, next ${stamp(r.next)}`}: ${r.task}`;
  }
  if (action === 'remove') {
    d.routines = d.routines.filter((x) => x !== r);
    save(d);
    activity('routine', { message: `Routine #${r.id} removed: ${r.task}` });
    return `Routine #${r.id} removed: ${r.task}`;
  }
  if (action === 'run_now') {
    r.next = Date.now();
    r.paused = false;
    r.manual = true;
    save(d);
    return `Routine #${r.id} will run in the next minute; the result comes to him by DM. Tell him so.`;
  }
  return 'Error: action must be add, list, pause, resume, remove or run_now.';
}

// for the dashboard
export const allRoutines = () => load().routines.map((r) => ({ ...r, schedule: scheduleText(r) }));
// add or change one from the Routines page (/routines.html): the same checks as in chat
export function addRoutine(fields) {
  const result = routineTool({ action: 'add', ...fields }, { speaker: { name: 'Chris' } });
  if (result.startsWith('Error')) throw new Error(result.slice(7));
  return { ok: true, message: `Routine added. First run: ${stamp(load().routines.at(-1).next)}` };
}
export function editRoutine(id, fields) {
  const d = load();
  const r = d.routines.find((x) => x.id === Number(id));
  if (!r) throw new Error('No such routine');
  const copy = { ...r };
  const bad = shape(copy, fields);
  if (bad) throw new Error(bad.slice(7));
  Object.assign(r, copy);
  if (r.paused) r.next = nextRun(r);
  save(d);
  activity('routine', { message: `Routine #${r.id} changed on the dashboard (${scheduleText(r)}): ${r.task}` });
  return { ok: true, message: `Saved. Next run: ${stamp(r.next)}` };
}
export function changeRoutine(id, what) {
  const d = load();
  const r = d.routines.find((x) => x.id === Number(id));
  if (!r) throw new Error('No such routine');
  if (what === 'remove') d.routines = d.routines.filter((x) => x !== r);
  else if (what === 'pause') r.paused = true;
  else if (what === 'resume') { r.paused = false; r.next = nextRun(r); }
  else if (what === 'run') { r.paused = false; r.next = Date.now(); r.manual = true; }
  else throw new Error('Unknown change');
  save(d);
  return { ok: true };
}

// The words of the run itself: what she's asked to do this time
export function runText(r) {
  return `Routine #${r.id}, which Chris set up (${scheduleText(r)}): "${r.task}". ` +
    "He isn't here: this runs on its own. Do it now with your tools, then write him a short Discord message with the result, in your own words. " +
    `It's now ${stamp(Date.now())}${r.manual ? ', and he started this run himself with Run now' : ''}: say that time if you mention when it ran, never the scheduled time. ` +
    (r.okRuns ? 'You did this before (your earlier runs are above): say what is new since then; if nothing is new or worth his time, say so in one short line. ' : 'This is its first run, so give him the result as it is now (there is no earlier run to compare with). ') +
    'Finish with the message itself: the tools are only to get the facts. Keep to what this routine is for: no morning brief, greetings for the time of day, reminders or questions about his day. ' +
    "Don't post anything publicly, message anyone else, push code or change settings in a routine: if the task needs that, get it ready and ask him in the message.";
}

// every 30 s: a routine that's due runs (one at a time); run(r) does the turn and the DM (index.js)
let running = false;
export function startRoutines(run) {
  const tick = async () => {
    if (running) return;
    const d = load();
    const now = Date.now();
    const due = d.routines.find((r) => !r.paused && r.next && r.next <= now);
    if (!due) return;
    if (now - due.next > LATE_MS) {
      activity('routine', { message: `Routine #${due.id} skipped: it was due ${stamp(due.next)} while Lyra was off` });
      due.next = nextRun(due, now);
      save(d);
      return;
    }
    running = true;
    const startedAt = Date.now();
    let ok = true, summary = '';
    try {
      summary = String(await run(due) || '').replace(/\s+/g, ' ').trim();
    } catch (err) {
      ok = false;
      summary = err.message;
      activity('error', { where: `routine #${due.id}`, message: err.message });
    } finally {
      running = false;
    }
    // read again: he may have changed routines while it ran
    const fresh = load();
    const r = fresh.routines.find((x) => x.id === due.id);
    if (r) {
      r.lastRun = startedAt;
      r.lastOk = ok;
      r.lastResult = summary.slice(0, 300);
      r.runs = (r.runs || 0) + 1;
      if (ok) r.okRuns = (r.okRuns || 0) + 1;
      delete r.manual;
      if (r.every === 'once') fresh.routines = fresh.routines.filter((x) => x !== r);
      else r.next = nextRun(r, Math.max(Date.now(), startedAt + 60_000));
      save(fresh);
    }
    logWork({ tool: 'routine', action: ok ? 'ran' : 'failed', what: `#${due.id} ${due.task}`, result: summary, where: `routine #${due.id}` });
    activity('routine', { message: `Routine #${due.id} ${ok ? 'ran' : 'failed'} in ${Math.round((Date.now() - startedAt) / 1000)}s: ${summary.slice(0, 160)}` });
  };
  setInterval(() => tick().catch(() => {}), 30_000).unref();
}

const owner = (ctx) => Boolean(ctx?.perms?.owner);
export const ROUTINE_TOOLS = {
  routine: {
    enabled: owner,
    definition: {
      type: 'function',
      function: {
        name: 'routine',
        description:
          'Routines: jobs Chris gives you once that you then do on your own on a schedule, sending him the result by DM ("every Sunday at 8pm, look at my week and send me a plan", "every morning at 9, check for earthquakes near Cyprus", "every 6 hours, check my channel"). ' +
          'Not for a one-off "remind me" (that is the reminder tool). add: task (what to do each time, in his words), every (day, weekday, weekend, week, hours, once), time (24-hour Cyprus HH:MM, e.g. 20:00; not for hours), day (for week: sunday…saturday), hours (for hours: 1-168). ' +
          'list shows them with numbers; pause, resume, remove and run_now take the id. Confirm the schedule back in plain words.',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['add', 'list', 'pause', 'resume', 'remove', 'run_now'] },
            task: { type: 'string', description: 'What to do each time, in his words' },
            every: { type: 'string', enum: EVERY },
            time: { type: 'string', description: '24-hour Cyprus time, HH:MM' },
            day: { type: 'string', enum: DAYS },
            hours: { type: 'number', description: 'every N hours' },
            id: { type: 'number' },
          },
          required: ['action'],
        },
      },
    },
    run: routineTool,
  },
};
