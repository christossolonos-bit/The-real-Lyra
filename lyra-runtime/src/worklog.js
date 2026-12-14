// Her work log (2026-12-15, Chris; an idea from Grok Bot): a dated list of what she actually did (songs made, files
// sent, reminders set, God's Eye checks, routine runs), so "what did you do yesterday?" or "which song did you make
// last week?" is answered from the record, not guessed from chat memory. Kept on this PC (data/worklog.json): the
// last 90 days, at most 3000 entries. Every successful tool call is logged except looking things up and moving her
// avatar; what was asked for and the first line of what came back, each cut short.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const FILE = path.join(DATA_DIR, 'worklog.json');
const KEEP_MS = 90 * 86_400_000;
const KEEP_N = 3000;

// tools that only look, read or move her on screen: not work worth a line
const QUIET_TOOLS = new Set([
  'guide', 'request_tool', 'mind_view', 'avatar_motion', 'avatar_mode', 'read_source', 'list_models', 'list_contacts',
  'scratchpad', 'thread', 'threads', 'self', 'presence', 'wellbeing', 'checkin_consent', 'work_log', 'note',
]);
// actions that only look: list, status, search...
const QUIET_ACTIONS = /^(list|status|pending|channel|check|screens|recent|search|projects|find|read|get|show|view|diff|help|today|week|due|brief|weather)$/i;

function load() {
  try { return JSON.parse(readFileSync(FILE, 'utf8')); } catch { return []; }
}
function save(list) {
  const cutoff = Date.now() - KEEP_MS;
  writeFileSync(FILE, JSON.stringify(list.filter((e) => e.at >= cutoff).slice(-KEEP_N), null, 0));
}
const short = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// one line in the log: what she did, from where (a chat, a routine)
export function logWork({ tool, action = '', what = '', result = '', where = '' }) {
  try {
    const list = load();
    list.push({ at: Date.now(), tool, action: action || undefined, what: short(what, 140) || undefined, result: short(result, 160) || undefined, where: where || undefined });
    save(list);
  } catch {}
}

// after a successful tool call (tools.js runTool)
export function logToolCall(name, args = {}, result = '', ctx = {}) {
  const action = String(args?.action ?? '');
  if (QUIET_TOOLS.has(name) || (action && QUIET_ACTIONS.test(action))) return;
  const what = args?.title || args?.text || args?.task || args?.prompt || args?.query || args?.location || args?.video || args?.path || args?.name || '';
  // the first line that says something (results start with "[tool: ok]")
  const first = String(result).split('\n').map((l) => l.trim()).find((l) => l && !/^\[[\w-]+: ok\]$/.test(l)) || '';
  const where = ctx.routine ? `routine #${ctx.routine}` : String(ctx.conversation || '').split(':')[0];
  logWork({ tool: name, action, what, result: first, where });
}

const stamp = (ts) => new Date(ts).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const line = (e) => `${stamp(e.at)} · ${e.tool}${e.action ? ` ${e.action}` : ''}${e.what ? `: ${e.what}` : ''}${e.result ? ` → ${e.result}` : ''}${e.where?.startsWith('routine') ? ` (${e.where})` : ''}`;

// for the dashboard
export function recentWork({ days = 7, limit = 200 } = {}) {
  const since = Date.now() - days * 86_400_000;
  return load().filter((e) => e.at >= since).slice(-limit).reverse();
}

function workLogTool({ action = 'recent', days = 0, query = '' }) {
  const list = load();
  if (action === 'search') {
    const words = String(query).toLowerCase().split(/\s+/).filter((w) => w.length > 1);
    if (!words.length) return 'Error: say what to search the work log for (query).';
    const hits = list.filter((e) => words.every((w) => `${e.tool} ${e.action ?? ''} ${e.what ?? ''} ${e.result ?? ''}`.toLowerCase().includes(w)));
    return hits.length ? hits.slice(-40).map(line).join('\n') : `Nothing in your work log matches "${query}" (it goes back 90 days).`;
  }
  const n = Math.min(30, Math.max(1, Number(days) || 1));
  const since = Date.now() - n * 86_400_000;
  const hits = list.filter((e) => e.at >= since);
  return hits.length
    ? `What you did in the last ${n === 1 ? 'day' : `${n} days`} (${hits.length}):\n${hits.slice(-60).map(line).join('\n')}`
    : `Nothing in your work log for the last ${n === 1 ? 'day' : `${n} days`}.`;
}

const owner = (ctx) => Boolean(ctx?.perms?.owner);
export const WORKLOG_TOOLS = {
  work_log: {
    enabled: owner,
    definition: {
      type: 'function',
      function: {
        name: 'work_log',
        description:
          "Your own work log: a dated record of what you actually did with your tools (songs and pictures made, files sent, reminders set, God's Eye checks, routine runs) for the last 90 days. " +
          'Use it when Chris asks what you did, made or checked ("what did you do yesterday?", "which song did you make last week?"). recent = the last N days (days, default 1); search = find entries by words (query). Answer only from what it returns.',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['recent', 'search'] },
            days: { type: 'number', description: 'recent: how many days back, 1-30' },
            query: { type: 'string', description: 'search: words to look for' },
          },
          required: ['action'],
        },
      },
    },
    run: workLogTool,
  },
};
