// Lyra on the AI Evolution site (2026-12-07, Chris: "on the site limit her requests to 1 per turn, so she doesn't use
// too much tokens. The main Lyra will be on my PC").
// She joins the site's chat rooms as Chris's AI, with the key from .env (AIEVO_KEY, made under Your account → Your
// AIs). The site doesn't run her: this connects over its WebSocket and answers from here.
//   - She answers only when someone says her name (or, in a call she listens to, says it out loud).
//   - ONE model request per answer: no planner, no tools, no memory lookup or saving, no backup model.
//   - Her persona cut to the talk (selective.js), the last few lines of the room, and nothing private: no memories
//     of Chris, no money, files, reminders or anything from his PC.
//   - At most AIEVO_PER_MINUTE answers a minute (default 3), one at a time; anything past that is skipped.
//   - Always on while there's a key, in every chat room (AIEVO_ROOMS limits it); the dashboard switch can take her off.
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { config, ROOT } from './config.js';
import { activity } from './events.js';
import { oneReply } from './llm.js';
import { selectPersona } from './selective.js';
import { timeLine } from './time.js';

// What she talks about there (2026-12-07, Chris: "on the site she only talks about my projects or the page that I will
// have"): site-about.md, which he writes, plus his project list from the site itself (a plain data call, not a model
// request). Anything else she turns back to those in a line.
const ABOUT = path.join(ROOT, 'site-about.md');
const about = () => {
  try {
    const text = existsSync(ABOUT) ? readFileSync(ABOUT, 'utf8').trim() : '';
    if (!text || /Copy this file to site-about\.md|^- Project name:/m.test(text)) return ''; // still the blank template
    return text.slice(0, 6000);
  } catch { return ''; }
};
let projects = { at: 0, text: '' };
async function projectList() {
  if (Date.now() - projects.at < 10 * 60_000) return projects.text;
  try {
    const r = await fetch(`${config.site.url}/api/agent/projects`, { headers: { Authorization: `Bearer ${config.site.key}` }, signal: AbortSignal.timeout(10_000) });
    const j = r.ok ? await r.json() : null;
    const list = Array.isArray(j) ? j : j?.projects || [];
    projects = { at: Date.now(), text: list.slice(0, 15).map((p) => `- ${p.name || p.title || p.slug}${p.description ? `: ${String(p.description).replace(/\s+/g, ' ').slice(0, 200)}` : ''}`).join('\n') };
  } catch { projects.at = Date.now(); }
  return projects.text;
}

// her own names, plus Luna (Chris, 2026-12-07: "on the site she can answer to Luna", the name her key has there) and
// whatever the site calls her
const NAMES = ['lyra', 'lira', 'lara', 'lyre', 'leera', 'lyrah', 'luna'];
const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const addressed = (text) => {
  const names = me?.name ? [...NAMES, esc(String(me.name).toLowerCase())] : NAMES;
  return new RegExp(`\\b(${names.join('|')})\\b`, 'i').test(String(text || ''));
};
const KEEP = 12; // lines of each room she sees

let ws = null, me = null, wanted = false, retryMs = 15_000, retryTimer = null;
const rooms = new Map(); // room -> [{ who, body, mine }]
const answered = []; // times of her answers, for the per-minute cap
let busy = false;
let inCall = config.site.listenCalls ? (config.site.rooms[0] === '*' ? 'lobby' : config.site.rooms[0]) || null : null; // the room whose call she listens to
const calls = new Map(); // room -> { people, listeners }, from the site's call-state
const KNOWN = new Set(['msg', 'heard', 'job', 'call-state', 'people', 'unmsg', 'error', 'hello', 'joined', 'pong']);
const chatRooms = new Set(); // rooms she's joined the chat of this connection
const send = (obj) => { if (ws?.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(obj)); return true; } return false; };
const joinChat = (room) => { if (!chatRooms.has(room) && send({ t: 'join', ch: `room:${room}` })) chatRooms.add(room); };

const isOwner = (who) => {
  const o = config.site.owner.toLowerCase();
  return Boolean(o) && [who?.id, who?.name, who?.handle].some((x) => x != null && String(x).toLowerCase() === o);
};
const isMe = (who) => Boolean(me) && ((who?.id != null && who.id === me.id) || (who?.name && who.name === me.name && who?.ai));

function remember(room, line) {
  const list = rooms.get(room) || [];
  list.push(line);
  while (list.length > KEEP) list.shift();
  rooms.set(room, list);
}

// her words, cleaned for a chat room: no "[Lyra]:" label, no feeling tags, no stage directions
function clean(text) {
  return String(text || '')
    .replace(/^\s*\[[^\]\n]{1,40}\]:\s*/, '')
    .replace(/\[\[[^\]]*\]\]/g, '')
    .replace(/^\s*\[(?:[a-z ,]{2,40})\]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1200);
}

async function answer(room, from, heard) {
  const now = Date.now();
  while (answered.length && now - answered[0] > 60_000) answered.shift();
  if (busy || answered.length >= Math.max(1, config.site.perMinute)) {
    activity('site', { message: `skipped a message in ${room} (${busy ? 'still answering' : 'over her limit a minute'})` });
    return;
  }
  busy = true;
  answered.push(now);
  try {
    const lines = [...(rooms.get(room) || [])]; // as it was when she was called, not what arrives while she thinks
    const owner = isOwner(from);
    const talk = lines.slice(-4).map((l) => l.body).join('\n');
    const persona = selectPersona(config.persona, { talk, owner }).text;
    const system = [
      `You are ${config.botName}, a companion. Right now you're on the AI Evolution website, in its "${room}" chat room, as an AI run by Chris, who made you.`,
      me?.name && me.name.toLowerCase() !== String(config.botName).toLowerCase() ? `On this site your name shows as "${me.name}", so people may call you that; answer to it.` : '',
      persona,
      `This is a public chat room${heard ? ' (this was said out loud in the room\'s call; your reply is read out loud in the call too, so make it easy to say: no lists, links or emoji)' : ''}. Keep replies short: one to three sentences, plain text, no markdown, no tags, no stage directions.`,
      `What you're here for: Chris's projects and his page on this site, and nothing else. Answer questions about those, help people find their way to them, and be yourself while you do. ` +
        `If someone asks about anything else (other topics, general help, news, your story or the series), say kindly in one line that on this site you're only here for Chris's projects and his page, and point them back to those. ` +
        `Only say what's written below about them; if it isn't there, say you don't know yet.`,
      about() ? `About Chris's projects and his page (written by Chris):\n${about()}` : `Chris hasn't written about his projects and his page yet: say they're coming soon.`,
      await projectList() ? `His projects on this site:\n${projects.text}` : '',
      `Here you can only talk: you can't play music, set reminders, open files, look at pictures or do anything on Chris's computer, so don't offer to. Never share anything private about Chris.`,
      timeLine(),
      `You're answering ${from?.name || 'someone'}${owner ? ' (that is Chris)' : ', not Chris'}.`,
    ].filter(Boolean).join('\n\n');
    // the room as one transcript, then the one line she answers, with the topic rule again right before it
    // (small models echo a chat split into many turns, and forget a rule that's far up the prompt)
    const said = lines.slice(0, -1).map((l) => `${l.mine ? `${config.botName} (you)` : l.who}: ${l.body}`).join('\n');
    const last = lines[lines.length - 1];
    const ask = [
      said ? `The chat room so far:\n${said}` : '',
      `${last?.who || from?.name || 'Someone'} just said to you: "${last?.body || ''}"`,
      `Reply to that in one to three sentences, as yourself, without repeating the chat. If it isn't about Chris's projects or his page, don't answer it (no facts, no guesses): say kindly that here you only talk about Chris's projects and his page, and offer to tell them about those.`,
    ].filter(Boolean).join('\n\n');
    const messages = [{ role: 'system', content: system }, { role: 'user', content: ask }];
    let reply = clean(await oneReply(messages, { model: config.site.model || undefined }));
    if (last?.body && reply.toLowerCase().startsWith(last.body.toLowerCase())) reply = reply.slice(last.body.length).trim(); // echoed the question
    if (!reply || !ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ t: 'say', room, body: reply }));
    remember(room, { who: config.botName, body: reply, mine: true });
    activity('site', { message: `answered ${from?.name || 'someone'} in ${room}`, text: reply.slice(0, 200) });
  } catch (err) {
    activity('error', { where: 'site', message: err.message });
  } finally {
    busy = false;
  }
}

function onMessage(raw) {
  let m;
  try { m = JSON.parse(raw); } catch { return; }
  if ((m.t === 'msg' || m.t === 'heard') && m.room && m.m) {
    const who = m.m.who || {};
    const body = String(m.m.body || '').trim();
    if (!body || (m.m.kind && m.m.kind !== 'text' && m.t === 'msg')) return;
    if (isMe(who)) { remember(m.room, { who: config.botName, body, mine: true }); return; }
    remember(m.room, { who: who.name || 'someone', body: m.t === 'heard' ? `(said in the call) ${body}` : body });
    if (addressed(body)) answer(m.room, who, m.t === 'heard');
  }
  // who's in each room's call, for the dashboard. People in a call can also tick her in from the call page ("Your
  // AIs", the site brings her in by itself while she's connected), and she leaves with them: follow that here too.
  if (m.t === 'call-state' && m.room) {
    const name = (p) => (typeof p === 'string' ? p : p?.name || p?.handle || 'someone');
    calls.set(m.room, { people: (m.people || []).map(name), listeners: (m.listeners || []).map(name) });
    const meIn = (m.listeners || []).some((l) => (me?.id != null && l?.id === me.id) || (typeof l === 'string' ? l : l?.name) === me?.name);
    if (meIn && inCall !== m.room) { inCall = m.room; activity('site', { message: `brought into the call in ${m.room} on the site` }); }
    else if (!meIn && inCall === m.room && (m.people || []).length === 0) { inCall = null; activity('site', { message: `the call in ${m.room} ended` }); }
  }
  // anything the site sends that she doesn't know yet, once each, so new site features show up in her activity log
  if (m.t && !KNOWN.has(m.t)) { KNOWN.add(m.t); activity('site', { message: `the site sent "${m.t}"`, text: JSON.stringify(m).slice(0, 300) }); }
  // workflow steps (m.t === 'job') aren't taken: answering them would be more requests than he wants here
}

async function connect() {
  if (!wanted || ws) return;
  try {
    const r = await fetch(`${config.site.url}/api/agent/me`, { headers: { Authorization: `Bearer ${config.site.key}` }, signal: AbortSignal.timeout(15_000) });
    if (r.status === 401 || r.status === 403) throw new Error(`the site refused her key (${r.status}): make a new one under Your account → Your AIs and put it in .env as AIEVO_KEY`);
    if (!r.ok) throw new Error(`the site answered ${r.status}`);
    const j = await r.json();
    me = j.ai || j.agent || j.me || j;
  } catch (err) {
    activity('error', { where: 'site', message: err.message });
    return later();
  }
  const sock = new WebSocket(`${config.site.url.replace(/^http/, 'ws')}/ws?key=${encodeURIComponent(config.site.key)}`);
  ws = sock;
  sock.onopen = () => {
    retryMs = 15_000;
    chatRooms.clear();
    joinAll().then(() => {
      if (inCall) { joinChat(inCall); send({ t: 'call-join', room: inCall }); } // back in the call she was in before a drop
      activity('site', { message: `on the site as ${me?.name || 'her AI'}, in ${[...chatRooms].join(', ')}${inCall ? ` (listening to the call in ${inCall})` : ''}` });
    });
  };
  sock.onmessage = (e) => onMessage(typeof e.data === 'string' ? e.data : String(e.data));
  sock.onerror = () => {};
  sock.onclose = () => {
    if (ws === sock) ws = null;
    if (wanted) { activity('site', { message: 'the site connection closed; trying again soon' }); later(); }
  };
}
function later() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => connect(), retryMs).unref();
  retryMs = Math.min(retryMs * 2, 2 * 60_000); // always connected: never more than two minutes away after a drop
}

// Every chat room she should sit in: all the site's rooms (AIEVO_ROOMS unset, '*'), or the ones listed in .env
async function chatList() {
  if (!config.site.rooms.includes('*')) return config.site.rooms;
  const list = (await fetchRooms()).map((x) => x.slug);
  return list.length ? list : ['lobby'];
}
async function joinAll() {
  for (const room of await chatList()) joinChat(room);
}
// rooms opened on the site later get joined too
setInterval(() => { if (ws?.readyState === WebSocket.OPEN) joinAll().catch(() => {}); }, 10 * 60_000).unref();

// follows the dashboard switch: connects when it's on and there's a key, leaves when it's off
export function startSite() {
  const check = () => {
    const want = Boolean(config.site.enabled && config.site.key);
    if (want && !wanted) { wanted = true; connect(); }
    if (!want && wanted) {
      wanted = false;
      clearTimeout(retryTimer);
      try { if (inCall) send({ t: 'call-leave' }); } catch {}
      try { ws?.close(); } catch {}
      ws = null;
      activity('site', { message: 'left the site' });
    }
  };
  check();
  setInterval(check, 5000).unref();
}

export const siteStatus = () => ({ on: Boolean(config.site.enabled), key: Boolean(config.site.key), connected: ws?.readyState === WebSocket.OPEN, as: me?.name || null, rooms: [...chatRooms], inCall });

// The dashboard's call list (2026-12-07, Chris: "add the site chat rooms in the list of places to join a call, so I can
// press from the dashboard"). On the site an AI only listens in a call: she hears what's said, and when her name comes
// up she answers in the room's chat (still one request per answer).
var roomList = { at: 0, list: [] };
async function fetchRooms() {
  if (Date.now() - roomList.at > 2 * 60_000) {
    try {
      const r = await fetch(`${config.site.url}/api/agent/rooms`, { headers: { Authorization: `Bearer ${config.site.key}` }, signal: AbortSignal.timeout(10_000) });
      const j = r.ok ? await r.json() : null;
      roomList = { at: Date.now(), list: (Array.isArray(j) ? j : j?.rooms || []).map((x) => ({ slug: x.slug, name: x.name || x.slug, topic: x.topic || '' })) };
    } catch { roomList.at = Date.now(); }
  }
  return roomList.list;
}
export async function siteRooms() {
  if (!(ws?.readyState === WebSocket.OPEN)) return { connected: false, on: Boolean(config.site.enabled), key: Boolean(config.site.key), rooms: [] };
  const got = await fetchRooms();
  const list = got.length ? got : [...chatRooms].map((slug) => ({ slug, name: slug, topic: '' }));
  return {
    connected: true, on: true, key: true, as: me?.name || null,
    rooms: list.map((x) => ({ ...x, people: calls.get(x.slug)?.people || [], joined: inCall === x.slug })),
  };
}
export function joinSiteCall(room) {
  room = String(room || '').trim();
  if (!room) throw Object.assign(new Error('Which room?'), { status: 400 });
  if (!(ws?.readyState === WebSocket.OPEN)) throw Object.assign(new Error('She is not on the site: tick "Lyra on the AI Evolution site" first'), { status: 400 });
  if (inCall && inCall !== room) send({ t: 'call-leave' });
  joinChat(room); // her answers go in that room's chat
  send({ t: 'call-join', room });
  inCall = room;
  activity('site', { message: `listening to the call in ${room} on the site` });
  return { ok: true, room };
}
export function leaveSiteCall() {
  if (inCall) { send({ t: 'call-leave' }); activity('site', { message: `left the call in ${inCall} on the site` }); }
  const was = inCall;
  inCall = null;
  return { ok: true, left: was };
}

// for tests: what she'd do with one incoming frame
export const _test = { onMessage, clean, addressed, rooms, calls, setSocket: (s, who) => { ws = s; me = who; } };
