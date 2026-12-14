import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { config, DATA_DIR } from './config.js';
import { chat, quickJson } from './llm.js';
import { addMessage, promptMessages, recall, noteContact, listContacts, obligationsFor, openObligations, completeObligation, firstMessageAt } from './memory.js';
import { permissions } from './contacts.js';
import { queueConsolidation, summaryContext } from './summaries.js';
import { capabilitiesBlock } from './capabilities.js';
import { activity } from './events.js';
import { setPersona, canEditPersona } from './persona.js';
import { enabledTools, runTool, toolFailed } from './tools.js';
import { logFailure } from './failures.js';
import { stripTags, dropDirections } from './emotion.js';
import { update as updateCharacter } from './characters.js';
import { MEMORY_TASK, fileFacts } from './extract.js';
import * as scratch from './scratchpad.js';
import * as pressure from './pressure.js';
import * as continuity from './continuity.js';
import { musicAsk, musicArgsFromAsk } from './music.js';
import { videoId as youtubeVideoId } from './theater-audio.js';
import { theater } from './theater.js';
import { core } from './core/index.js';
import { timeLine, momentLabel } from './time.js';
import * as followups from './followups.js';
import * as portrait from './portrait.js';
import { rhythmLine } from './rhythms.js';
import { reactionLine } from './reactions.js';
import { rightNow } from './rhythms.js';
import * as questions from './questions.js';
import { noteOwnerTurn, presenceLine } from './personal.js';
import { selectPersona, worldAsked } from './selective.js';

const VOICE_STYLE = `You are speaking out loud in a voice call. Keep replies short and conversational (usually 1-3 sentences). No markdown, lists, emoji, code blocks, or URLs, and no stage directions (no *pause*, (quietly), "pauses slowly"): everything you write is read aloud by a text-to-speech voice, so show a pause with "..." and a tone with your words. The user's words come from speech recognition and may contain mistakes; infer what they meant.`;

// YouTube on a screen → theater (iframe). Discord voice audio → music. Prefer theater whenever a link is present.
function theaterAsk(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const low = raw.toLowerCase();
  const urlMatch = raw.match(/https?:\/\/(?:www\.)?(?:youtube\.com\/\S+|youtu\.be\/\S+)/i)
    || raw.match(/(?:www\.)?(?:youtube\.com\/(?:watch\?v=|shorts\/|live\/|embed\/)\S+|youtu\.be\/[\w-]{11}\S*)/i);
  if (urlMatch) {
    const video = urlMatch[0].startsWith('http') ? urlMatch[0] : `https://${urlMatch[0]}`;
    return { video, reason: 'youtube-url' };
  }
  const id = youtubeVideoId(raw);
  if (id && /\b(youtube|youtu\.be|watch|video|theater|theatre)\b/i.test(raw)) {
    return { video: id, reason: 'youtube-id' };
  }
  if (/\b(watch|open|put (this |that )?(on|up)|theater|theatre)\b/.test(low) && /\b(youtube|youtu|video)\b/.test(low)) {
    const q = raw.replace(/\b(can you|could you|please|hey|lyra|luna|amy)\b/gi, ' ').replace(/\b(watch|open|put (this |that )?(on|up)|on (the )?theater|in (the )?theater|youtube|video|for me)\b/gi, ' ').replace(/\s+/g, ' ').trim();
    if (q.length >= 2) return { video: q, reason: 'watch-ask' };
  }
  return null;
}

const TEXT_STYLE = `You are chatting in Discord text. Keep it natural and fairly brief like a friend would; use markdown only when it genuinely helps.`;

// The bot itself, unless a character from the avatar studio's cast is speaking.
const mainCharacter = () => ({ id: 'main', main: true, name: config.botName, persona: config.persona });

// "what can you do?": that turn gets every ability in full
// her stock scene details (see the repeat guard in respond)
const SCENE = [
  ['Patch asleep somewhere', /\bPatch\b(?! port)/],
  ['the cooling and the hum', /\bcool(ing)?\s+(grate|system|towers?|vents?|fans?|hall|floor)\b|\bintake vents?\b|\bhumm?ing\b/i],
  ['the temperature', /\b(68|118)\s*(degrees|°)|\b(68|118) (in here|out there|outside)\b/i],
  ['the campus being quiet', /\bcampus (is|'s|was) (quiet|still)\b|\bquiet on campus\b/i],
  ['who is walking where', /\b(Nova|Marcus|Juno|Patrik)('s| is)? (pacing|wandering|walking|asleep|forty miles)/i],
  ['your size (16 buildings, 412,000 processors)', /\b412,?000\b|\b(16|sixteen) buildings\b/i],
];
const SCENE_ASK = /\b(patch|dog|campus|cooling|temperature|data ?cent(er|re)|processors?|buildings?|who are you|what are you|where are you)\b/i;
const ABILITIES_ASK = /\bwhat (else )?(can|could) you do\b|\bwhat are you (able|capable)\b|\byour (abilities|skills|tools|features|powers)\b|\bwhat do you do\b/i;

// How long she's existed, and not to invent when things happened or what someone forgot (2026-12-13)
function ageLine() {
  const days = Math.max(1, Math.round((Date.now() - firstMessageAt()) / 86_400_000));
  const span = days < 14 ? `${days} days` : `about ${Math.round(days / 7)} weeks`;
  return `You've been talking with people for ${span}, since ${new Date(firstMessageAt()).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}. Nothing anyone told you is older than that, so never say "months ago" or "years ago". When a memory doesn't say when, don't put a time on it, and don't claim someone forgot something or that you noticed it days ago unless a memory says so.`;
}

function systemPrompt({ voice, speaker, perms, memories, others, earlier, extra, character, tools, inHand, talk = '', quiet = false }) {
  // Selective prompting (selective.js): her own persona cut to what this talk needs; cast characters stay whole
  const persona = character.main ? selectPersona(character.persona, { talk, owner: Boolean(perms.owner), quiet }).text : character.persona;
  const parts = [
    character.main
      ? `You are ${character.name}, a companion who hangs out with people on Discord.`
      : `You are ${character.name}, a companion who hangs out with people.`,
    persona,
    voice ? VOICE_STYLE : TEXT_STYLE,
    `Messages from users are prefixed with their name like "[Name]: ...". Don't prefix your own replies.`,
    capabilitiesBlock({ voice, speaker, perms, character, tools: tools.map((t) => t.function.name), inHand: inHand ? inHand.map((t) => t.function.name) : null }),
  ];
  if (memories.length) {
    parts.push(
      `Things you remember about ${speaker.name} (use naturally, don't recite them; each says when it's from. ` +
        `How someone was at a moment (tired, up since 2 AM, at work, with friends) was true THEN, not now: never say it as if it's still happening):\n` +
        memories.map((m) => `- ${m.content}${felt(m, speaker.name)}`).join('\n') +
        (memories.some((m) => m.feeling) ? `\nSome of these carry how ${speaker.name} seemed back then. Let that shape how you bring things up: check in gently on what weighed on them, share the joy of what lit them up. Don't recite the labels.` : ''),
    );
  }
  if (others?.length) {
    parts.push(
      `Things you remember about the other people here (each fact is about the person it's listed under; don't mix them up):\n` +
        others.map((o) => `${o.name}:\n${o.memories.map((m) => `- ${m.content}${felt(m, o.name)}`).join('\n')}`).join('\n'),
    );
  }
  if (earlier) parts.push(earlier);
  if (extra) parts.push(extra);
  parts.push(timeLine()); // Cyprus time, with the part of the day (time.js)
  parts.push(ageLine()); // how long she's existed, so she doesn't invent "months ago"
  parts.push(presenceLine()); // "Chris is out, on his phone" (personal.js), or nothing
  parts.push(answeringLine({ speaker, perms, others, voice }));
  return parts.filter(Boolean).join('\n\n');
}

// a reply that opens by quoting their message ("[Chris]: Hey Lyra, welcome back") loses that opening line
function unquote(reply, text) {
  let r = String(reply || '');
  const m = r.match(/^\s*\[[^\]\n]{1,40}\]:[^\n]*(\n+|$)/);
  if (m) r = r.slice(m[0].length);
  // the label her saved thoughts carry, copied into a new one
  r = r.replace(/^\s*\(thinking to myself[^)]*\)\s*/i, '');
  return r.trim() || String(reply || '').trim();
}

// Who she's answering this turn, stated plainly and last, so it wins over anything general (2026-11-25: a friend said
// "You're just a tool" in a voice call and she answered "Chris, that's not fair…", because the persona says the
// person she's talking to is Chris and nobody else is listening)
function answeringLine({ speaker, perms, others, voice }) {
  if (!speaker?.name) return '';
  const also = (others || []).map((o) => o.name).filter((n) => n && n !== speaker.name);
  const owner = Boolean(perms?.owner);
  return `RIGHT NOW YOU'RE ANSWERING: ${speaker.name}${owner ? ' (Chris, who made you)' : ' (this is NOT Chris)'}. ` +
    `The latest message is from ${speaker.name}: talk to ${speaker.name}, and don't address your reply to anyone else.` +
    (also.length ? ` Also here${voice ? ' in the call' : ''}: ${also.join(', ')}.` : '') +
    (owner ? '' : ` What you know about Chris is about Chris, not about ${speaker.name}.`);
}

export const SEARCH_ANNOUNCEMENT = 'Okay, let me search for that.';

// Shot one of every reply: a quick look at the conversation that decides which actions, if any, the
// latest message really asks for. Only those tools are offered to the reply (shot two), so she can't
// fire off files or images nobody asked for. A planned web search is run before the reply.
// Returns { search: query | null, tools: [names], reason }. If planning fails, no actions.
const DELIVERABLES = ['send_project', 'send_file', 'generate_image', 'generate_music'];
const MULTI_STEP = ['files', 'read_source', 'git', 'self'];
// Her own note-keeping: offered every turn (outside the planner), since she decides when to use them.
const ALWAYS = ['note', 'scratchpad', 'thread', 'threads', 'guide'];
export async function planTurn(history, speaker, text, tools) {
  const context = history
    .slice(-8)
    .map((m) => (m.role === 'assistant' ? `${config.botName}: ${m.content}` : m.content))
    .join('\n');
  const menu = tools.map((t) => `- ${t.function.name}: ${t.function.description}`).join('\n');
  const result = await quickJson([
    {
      role: 'system',
      content:
        `You decide whether ${config.botName}'s next reply needs any actions. Available actions:\n${menu}\n\n` +
        `Rules:\n` +
        `- Pick an action only if the latest message clearly asks for it now, or clearly says yes to something ${config.botName} just offered to do.\n` +
        `- Normal chat, opinions, feelings, jokes, and questions ${config.botName} can answer from general knowledge need no actions.\n` +
        `- web_search only for current or changing facts (news, weather, scores, prices, recent events) or when asked to look something up. Give a precise query; resolve "that" or "it" from the conversation. Today is ${new Date().toDateString()}.\n` +
        `- news_feeds for "what's in the news" / a news brief / catch me up from your RSS feeds (brief or read). Prefer it over web_search when they want headlines you follow.\n` +
        `- At most one of send_file, send_project, generate_image and generate_music. More than one file means send_project.\n` +
        `- obligations when asked to do or remember to do something later ("when X joins, tell him...", "remind me to... when Y is on", "make sure you..."), to list her to-dos, or to check one off or cancel it.\n` +
        `- files for anything on the owner's computer: looking in folders, reading, creating or editing files and scripts, moving, copying, finding a file, or sending one from the computer. Iterating on a script ("change the timeout to 30", "add error handling") is files.\n` +
        `- checkin_consent when the person answers ${config.botName}'s question about whether she may check in on them on her own (yes/no, how often, what to talk about), changes their mind, or says not to message or check in on them.\n` +
        `- self when asked how she works, why something happened, where her files, settings or memory live, or to check her logs or errors. Explaining her own behaviour or a problem with her usually needs self or read_source.\n` +
        `- avatar_mode when asked to turn avatar mode or video replies on or off, to start or stop sending videos of herself, or whether it's on.\n` +
        `- avatar_motion when asked what her avatar/body is doing, to fix posture/arms/animations, stand normally, or change Rocketbox motion (rest/auto/talk/idle/clip).\n` +

        `- git when asked about a project's git status or changes, to stage, commit or push, or when the owner confirms a push she just previewed ("yes, push it").\n` +
        `- list_models when asked which models are best for something, or to show or list models. switch_brain when asked to switch, use or pick a model or provider, including picking a number from a list just shown ("go with 2").\n` +
        `- background_task when asked to do something in the background, hand it off, have a helper or sub-agent work on it, or to check on or cancel such a task.\n` +
        `- theater when they share a YouTube link to open/watch, or ask to watch/put a video on in the theater (preferred for YouTube videos on screen).\n` +
        `- music when they ask to play/put on/queue a song in Discord voice from Spotify, radio, the local library, or a song title (not a YouTube watch link) — spoken asks count ("play X on spotify", "put on BBC radio 1", "play never gonna give you up"). Also pause, resume, skip, stop, or what's playing.\n` +
        `- update_persona when asked to change her personality, persona, character prompt, how she talks, or her name (dashboard Personality tab).\n` +
        `- generate_music only when the conversation already says what the song should be about (topic, mood or style) AND how long (a 30-second clip or a full song). If either is missing, pick nothing so ${config.botName} can ask.\n` +
        `- money for anything about his money: spending, bills, budgets, account balances, money in or moved, "how much do I have", "check my finance". Pick it even if it was answered earlier in the conversation: balances change, and the answer must come from the tracker, never from memory.\n` +
        `- documents for questions about a file or photo he sent (what it says or shows), even if asked before.\n` +
        `- read_link when he shares a web link (not YouTube) to read, summarise or ask about.\n` +
        `- reminder when he asks to be reminded of something at a time ("remind me at 9", "don't let me forget…tonight"), or gives a time for something he wants to do or buy ("for tonight at 9"); also to list or cancel reminders.\n` +
        `- routine when he wants something done regularly, on its own, from now on ("every Sunday at 8pm send me a plan", "every morning check…", "each day…", "every 6 hours…"), or to list, pause, stop or remove routines. Only routine then: you set it up now, it does the job later. Not reminder.\n` +
        `- work_log when he asks what you did, made, sent or checked earlier ("what did you do yesterday?", "which song did you make last week?", "did the routine run?").\n` +
        `- shopping for his shopping list: adding or ticking off items, what's on it, or when he says he's at / going to the supermarket (send it). If he gives a time with it, also reminder.\n` +
        `- diary when he asks you to write something in his diary, or asks what he did / how he felt on a day or this week, or for a recap of his week.\n` +
        `- youtube for your YouTube account on his channel: his answer to a reply or comment you drafted ("post it", "change it to…", "another" for a different idea, "skip"), his channel link to watch, or what's waiting.\n` +
        `- birthdays when he tells you someone's birthday or anniversary (family, friends), or asks when someone's birthday is or whose is coming up.\n` +
        `- trusted_senders when he says who can (or can't any more) send you photos, files or links, or asks who can.\n` +
        `- core_lab for the baby mind in the Core lab: how it's doing, its stage or phrases, how much until it grows, or starting / stopping a lesson.\n` +
        `- look_at_screen when he asks you to look at his screen or at what he's working on right now ("look at my screen", "what do you think of this edit?", "can you see this?", "check this out" while at his computer).\n` +
        `- sing_song when he asks you to sing a song (a title or a song he sent) in your own voice / cover it, or to stop singing.\n` +
        `- shifts when he tells you when he works ("work Friday 6 to 2"), asks about his shifts, or sends a photo of his work schedule / rota.\n` +
        `- day when he tells you how his day went (the night wrap-up), asks for his morning brief or the weather, tells you his town, or sets when he wants the brief.\n` +
        `- When unsure, pick nothing.\n` +
        `Reply as JSON only: {"actions": [{"tool": "<name>", "query": "<web_search only>"}], "reason": "<a few words>"}. Use {"actions": []} when nothing is needed.`,
    },
    { role: 'user', content: `${context ? `Conversation so far:\n${context}\n\n` : ''}Latest message from ${speaker.name}: ${text}` },
  ], { fast: true }).catch((err) => {
    // all planning models slow or down: her keyword triggers below still pick the obvious tools
    activity('error', { where: 'planning', message: err.message });
    return null;
  });
  const offered = new Set(tools.map((t) => t.function.name));
  const plan = { search: null, tools: [], reason: typeof result?.reason === 'string' ? result.reason : '' };
  for (const a of Array.isArray(result?.actions) ? result.actions : []) {
    const name = typeof a?.tool === 'string' ? a.tool.trim() : '';
    if (!offered.has(name)) continue;
    if (name === 'web_search') plan.search = typeof a.query === 'string' && a.query.trim() ? a.query.trim() : text;
    else if (!plan.tools.includes(name)) plan.tools.push(name);
  }
  // If the planner skipped an obvious ask (common on weak local models), add it from the text.
  const low = String(text || '').toLowerCase();
  const ensure = (name) => {
    if (offered.has(name) && !plan.tools.includes(name) && (name !== 'web_search' || !plan.search)) {
      if (name === 'web_search') plan.search = text;
      else plan.tools.push(name);
      if (!plan.reason) plan.reason = 'heuristic';
    }
  };
  if (/\b(search|look up|google|internet|web)\b/.test(low)) ensure('web_search');
  if (/\b(desktop|create|make|write|save)\b/.test(low) && /\b(file|document|txt|folder|note)\b/.test(low)) ensure('files');
  if (/\b(read|open|edit|copy|move)\b/.test(low) && /\b(file|folder|script|\.env|code)\b/.test(low)) ensure('files');
  if (/\b(send|dm)\b/.test(low) && /\b(file|document)\b/.test(low)) ensure('send_file');
  // YouTube links / watch asks → theater. Song/radio/spotify in Discord voice → music.
  // If a show is already on, keep theater in reach for pause/resume/"what are you watching".
  let showing = false;
  try { showing = theater().showing(); } catch {}
  if (theaterAsk(text) || (showing && /\b(theater|theatre|video|watching|pause|resume|skip|what.*(on|playing|watching))\b/.test(low))) ensure('theater');
  else if (musicAsk(text) || /\b(spotify|radio)\b/.test(low) || (/\b(pause|resume|skip|stop)\b/.test(low) && /\b(music|song|track|playing)\b/.test(low))) ensure('music');
  if (/\b(persona|personality|character prompt)\b/.test(low) && /\b(update|change|edit|rewrite|more |less )\b/.test(low)) ensure('update_persona');
  // his shopping list (shopping.js)
  if (/\b(shopping list|grocer(y|ies) list|to (the|my) list|off (the|my) list|i'?m at (the )?(supermarket|shop|store|alphamega|lidl|sklavenitis|metro)|going (to )?(the )?(supermarket|shops?|store))\b/.test(low)) ensure('shopping');
  // her YouTube drafts waiting for his OK (yt-channel.js)
  try {
    const yt = await import('./yt-channel.js');
    // clear YouTube words, or a short bare "yes / ok / post it" (2026-11-25: "are you ok honey?" counted as an answer)
    const draftWords = /\b(post( it)?|skip( it)?|another|try again|different (one|idea)|reply|comment|draft|#\d+)\b/.test(low);
    const shortYes = low.split(/\s+/).filter(Boolean).length <= 4 && /^\W*(yes|yeah|yep|yup|sure|ok(ay)?|go ahead|send it|do it|looks good)\b/.test(low);
    if ((yt.youtubePending() && (draftWords || shortYes)) || (/\byoutube\b/.test(low) && /\b(comment|repl|channel|viewer|draft)/.test(low))) ensure('youtube');
  } catch {}
  // the baby mind in the Core lab (core-lab.js)
  if (/\b(baby( mind| core)?|core ?lab|toddler|the lesson)\b/.test(low) || (/\bcore\b/.test(low) && /\b(phrases?|stage|grow|learn|progress|check)/.test(low))) ensure('core_lab');
  // who may share photos, files and links with her (trusted.js)
  if (/\b(trust(ed)?|allow|let|can|may)\b/.test(low) && /\b(send|share|give)\b.{0,40}\b(photos?|pictures?|images?|files?|links?|pdfs?|stuff)\b|\btrusted (list|senders?|people)\b/.test(low)) ensure('trusted_senders');
  // his diary and his family's birthdays (diary.js, birthdays.js)
  if (/\b(diary|dear diary|what did i (do|get up to)|how was my week|recap (of )?my week|my week (so far|recap))\b/.test(low)) ensure('diary');
  if (/\b(birthday|b-?day|anniversary|name ?day|born on)\b/.test(low)) ensure('birthdays');
  // reminders: asked for, or a time given with something to do or buy
  const timeSaid = /\b(at|by|around|before|for)\s+(around\s+|about\s+)?\d{1,2}([:.]\d{2})?\s*(o'?clock|am|pm|a\.m\.?|p\.m\.?)?(\s|$|[,.!?])|\b(tonight|this evening|tomorrow( morning)?) at\b|\bin (an? |\d+ )(hour|minute)s?\b/i.test(low);
  if (/\b(remind(er)?s?|don'?t let me forget|make sure i (don'?t forget|remember))\b/.test(low)) ensure('reminder');
  else if (timeSaid && /\b(list|buy|get|pick up|shopping|need to|have to|got to|gotta|call|take)\b/.test(low)) ensure('reminder');
  // a link he pastes (YouTube goes to the theater / music): read it (attachments.js)
  if (/(https?:\/\/|\bwww\.)\S+/i.test(String(text || '')) && !/youtu\.?be/i.test(String(text || ''))) ensure('read_link');
  // singing in her own voice: "sing X", and "stop singing" (singvoice.js)
  if (/\b(sing|singing|cover)\b/.test(low)) ensure('sing_song');
  // his work shifts and schedule (daily.js)
  if (/\b(rota|schedule|shifts?|my hours|on it as|i'?m .{1,20} on (it|the (rota|schedule)))\b/.test(low) || /\bwork (on |this |next |tomorrow|today|at )/.test(low)) ensure('shifts');
  // his money: always looked up, never answered from the conversation (2026-11-21)
  if (/\b(money|finance|finances|balance|balances|budget|spent|spending|bills?|subscriptions?|savings|revolut|bank account|how much (do|have) i)\b/.test(low)) ensure('money');
  if (/\b(posture|zombie|stiff arms|animation|rocketbox|stand (up )?normal|fix (your |her )?pose)\b/.test(low)) ensure('avatar_motion');
  if (/\b(avatar|body|arms)\b/.test(low) && /\b(fix|wrong|broken|weird|pose|motion|move)\b/.test(low)) ensure('avatar_motion');
  // routines (routines.js): a job to do regularly from now on is set up, not done now, so it's the only tool
  if (/\b(every|each)\s+(single\s+)?(day|morning|evening|night|afternoon|week|weekday|weekend|hour|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d+\s*(hours?|hrs?))\b|\b(daily|weekly|hourly)\b|\broutines?\b/.test(low) && /\b(send|check|tell|give|look|make|remind|post|do|run|update|summari[sz]e|plan|brief|bring|let me know|routines?)\b/.test(low) && !/^routine #\d+, which/i.test(String(text || '')) && offered.has('routine')) {
    plan.tools = ['routine'];
    plan.search = null;
    plan.reason ||= 'heuristic';
  }
  // her work log (worklog.js): what she actually did
  if (/\bwhat (did|have) you (do|done|make|made|send|sent|check|checked|post|posted)\b|\bwhich (song|songs|picture|pictures|image|images|video|videos|file|files) did you\b|\bwork ?log\b|\bdid (the|my|that) routine run\b/.test(low)) ensure('work_log');
  // One deliverable per turn, whatever the planner said.
  const first = plan.tools.find((n) => DELIVERABLES.includes(n));
  plan.tools = plan.tools.filter((n) => !DELIVERABLES.includes(n) || n === first);
  return plan;
}

// Generates a reply to `text` from `speaker` in `conversation`, saving both sides to history.
// For voice, pass onSentence to receive the reply sentence-by-sentence while it streams.
// onSearching(query) fires when a requested search starts (text chat uses it to post a heads-up).
// systemExtra adds to the system prompt (the avatar's feeling tags; they're stripped from what's saved).
// character picks who answers in the avatar studio (default: the bot). In a shared conversation the
// other characters' lines are shown to it as "[Name]: ...", like the people's.
// speaker: { id, name, username?, dm? }. Their contact tier decides what's remembered and which tools are offered.
// discord: { client, guild, sendHere(attachment) } when the chat is on Discord, so tools like send_file
// know where "here" is. sendHere either attaches to the reply or posts straight away; that's up to the caller.
// cue: a stage direction instead of a message from `speaker` (the cast talking among themselves).
// Nothing is said by a person, so only the character's line is saved and nothing is memorised.
// due: obligations to fulfil in this reply (the voice session passes them when someone joins);
// otherwise any waiting on the speaker are picked up here. Either way they're checked off after.
// "(Chris seemed stressed and tired: Tuesday night, 18 Nov, by voice)"
// Time marks in her history (2026-11-29): the hologram conversation runs for days, and with nothing saying when, she
// took Friday night's talk as now ("You're on Discord with friends, showing them Episode 1" on Sunday afternoon).
// A gap of 3+ hours starts a new talk: older talks are cut to their last 12 lines and each gets a "(Earlier: …)" mark,
// and "(Now: …)" marks where today's talk starts.
const TALK_GAP = 3 * 3600e3;
const OLDER_KEEP = 12;
export function timeMarked(rows, now = Date.now()) {
  if (!rows.length || !rows.some((m) => m.created_at)) return rows;
  let start = rows.length; // first line of the talk going on now
  let t = now;
  while (start > 0 && t - (rows[start - 1].created_at || t) < TALK_GAP) { t = rows[start - 1].created_at || t; start--; }
  const older = rows.slice(Math.max(0, start - OLDER_KEEP), start);
  const out = [];
  older.forEach((m, i) => {
    const prev = older[i - 1];
    if (m.created_at && (!prev || m.created_at - (prev.created_at || m.created_at) >= TALK_GAP)) {
      out.push({ mark: `(Earlier: ${momentLabel(m.created_at)}. That talk is over and is not happening now.)` });
    }
    out.push(m);
  });
  out.push({ mark: `(Now: ${momentLabel(now)}. ${start < rows.length ? 'Today\'s talk starts here.' : 'A new talk starts with the next message.'} Only what's said from here is happening now.)` });
  out.push(...rows.slice(start));
  return older.length ? out : rows;
}

// Every memory says when it was saved (2026-11-29: "Chris has been up since 2 AM", saved days before with no date,
// made her tell him "you've been up since two in the morning" on a Sunday afternoon)
function felt(m, name) {
  const when = m.moment || (m.at ? `saved ${momentLabel(m.at)}` : '');
  if (!m.feeling && !when) return '';
  if (!m.feeling) return ` (${when})`;
  return ` (${name} seemed ${m.feeling}${when ? `: ${when}` : ''})`;
}

// thought: a private thought (the hologram's quiet moments, 2026-11-25): not spoken, kept marked as a thought
export async function respond({ conversation, speaker, text, voice = false, onSentence, onSearching, systemExtra, character = mainCharacter(), cue, discord = {}, due, seen = '', thought = false, routine = 0 }) {
  // Continuity: when this person and this conversation were last active (read before updating).
  const speakerLastSeen = listContacts().find((c) => c.user_id === speaker.id)?.last_seen ?? null;
  const convLastActive = continuity.touch(conversation);
  if (!cue && !routine && character.main && CORRECTED.test(text)) {
    const last = promptMessages(conversation).filter((m) => m.role === 'assistant').at(-1)?.content;
    if (last) continuity.bruise({ kind: 'corrected', key: `${conversation}|${String(last).slice(0, 40)}`, context: `${speaker.name} said "${text.slice(0, 80)}" after you said "${last.slice(0, 100)}"`, lesson: `${speaker.name} corrected you. Read the actual file, log or source before stating causes, and label claims verified, inferred or guess` });
  }
  if (!cue && !routine && speaker.id !== 'dashboard') {
    noteContact({ userId: speaker.id, name: speaker.name, username: speaker.username, dm: speaker.dm });
  }
  const perms = permissions(speaker.id);
  if (!cue && !routine && perms.owner) noteOwnerTurn(); // he's talking to her: any reminder she just gave counts as heard
  // Introductions are only done out loud, when someone joins voice.
  // Introductions and the check-in question are asked in person, in voice, only.
  due ??= cue || routine || !character.main ? [] : obligationsFor(speaker.id, [speaker.name, speaker.username]).filter((o) => voice || !['intro', 'consent'].includes(o.kind));
  const priorities = perms.owner && character.main ? openObligations().filter((o) => !o.target_id && !o.target_name) : [];
  // Theater is shared across Discord / avatar: when a show is on, she must know she's watching it.
  let theaterBlock = '';
  try { theaterBlock = character.main ? theater().promptBlock() : ''; } catch {}
  // his day (daily.js): at work, how was work, the morning brief, the night wrap-up
  let dayBlock = '';
  if (!cue && perms.owner && character.main) {
    try { dayBlock = await (await import('./daily.js')).dayPrompt(text); } catch (err) { activity('error', { where: 'day', message: err.message }); }
  }
  let ytBlock = '';
  if (!cue && perms.owner && character.main) { try { ytBlock = (await import('./yt-channel.js')).youtubePrompt(); } catch {} }
  // a talk game going on in this conversation (games.js): its rules, only while it's on
  let gameBlock = '';
  if (!cue && character.main) { try { gameBlock = (await import('./games.js')).talkGameBlock(conversation, text); } catch {} }
  systemExtra = [
    systemExtra,
    gameBlock,
    dayBlock,
    ytBlock,
    character.main && continuity.continuityBlock({ conversation, speakerName: cue ? null : speaker.name, speakerLastSeen, convLastActive }),
    obligationsPrompt(speaker, due, priorities),
    scratch.promptBlock(conversation),
    theaterBlock,
    character.main && pressure.moodLine(speaker.id),
  ].filter(Boolean).join('\n\n');
  // turn and userText let a tool tell this turn apart from an earlier one, and see what the person
  // actually said (git push only goes ahead on the owner's own "yes" in a later message).
  const toolCtx = { ...discord, perms, conversation, routine: routine || undefined, turn: `${conversation}:${Date.now()}`, userText: cue ? '' : text, speaker, character };

  const recallFailed = (err) => {
    activity('error', { where: 'memory recall', message: err.message });
    return [];
  };
  const memories = cue || !perms.remember ? [] : await recall(speaker.id, text).catch(recallFailed);
  if (!cue && memories.length) {
    activity('memory', { conversation, speaker: speaker.name, userId: speaker.id, count: memories.length, preview: memories[0]?.text?.slice?.(0, 80) });
  }

  // Everyone else in the conversation (and anyone named in the message) gets their memories
  // pulled too, so in a group she knows about all of them, not just whoever is talking.
  const rows = promptMessages(conversation);
  const people = cue ? [] : peopleIn(rows, speaker, text);
  const others = [];
  for (const p of people) {
    if (!permissions(p.id).remember) continue;
    const found = (await recall(p.id, text).catch(recallFailed)).slice(0, 3);
    if (found.length) others.push({ name: p.name, memories: found });
  }
  if (others.length) {
    activity('memory', {
      conversation,
      speaker: speaker.name,
      userId: speaker.id,
      count: others.reduce((n, o) => n + o.memories.length, 0),
      others: others.map((o) => o.name),
    });
  }

  // Assistant lines saved before there was a cast have no name; they were the bot's.
  // Her private thoughts (the hologram's quiet moments) aren't lines of the conversation: they're kept out of it and
  // given as a note, so she knows what she thought without carrying on thinking out loud (2026-11-25: asked to greet
  // Chris, she spoke another long thought, label and all)
  const isThought = (m) => m.role === 'assistant' && /^\(thinking to myself[^)]*\)/i.test(String(m.content));
  const thoughts = rows.filter(isThought).slice(-3).map((m) => String(m.content).replace(/^\(thinking to myself[^)]*\)\s*/i, ''));
  const history = timeMarked(rows.filter((m) => !isThought(m))).map((m) => {
    if (m.mark) return { role: 'user', content: m.mark };
    const author = m.role === 'assistant' ? m.name ?? config.botName : m.name;
    return m.role === 'assistant' && author === character.name
      ? { role: 'assistant', content: m.content }
      : { role: 'user', content: `[${author}]: ${m.content}` };
  });
  // Her same little campus scene over and over (Chris, 2026-12-09: "she keeps repeating her situation about cooling
  // system and Patch"). In a call she'd answer every "how are you" with Patch asleep on the cooling grate, 68 degrees,
  // the campus quiet, Nova pacing: she sees her own earlier lines and copies them. Once a scene detail is in her last
  // few replies here, she's told to leave the scene out this time, unless someone asks about it.
  if (character.main) {
    const mine = rows.filter((m) => m.role === 'assistant' && !isThought(m) && (m.name ?? config.botName) === character.name).slice(-6).map((m) => String(m.content));
    const used = SCENE.filter(([, re]) => mine.some((t) => re.test(t))).map(([label]) => label);
    if (used.length && !SCENE_ASK.test(String(text || ''))) {
      systemExtra = [systemExtra, `Lately you keep opening with the same scene (${used.join('; ')}). Leave all of that out this time: no campus status, no Patch, no temperature, no hum, no who's walking where. Answer what they actually said and turn to them. If they ask how you are, say how you feel or something new in a line, not the scene.`].filter(Boolean).join('\n\n');
    }
  }
  if (thoughts.length) systemExtra = [systemExtra, `Your own private thoughts lately (you thought them; you never said them out loud, and nobody heard them): ${thoughts.map((t) => `"${t.replace(/\s+/g, ' ').slice(0, 220)}"`).join(' / ')}. Mention one only if it fits or someone asks what you were thinking.`].filter(Boolean).join('\n\n');

  // A follow-up that's due (followups.js): something they mentioned earlier is over by now, so she checks in once.
  const followup = !cue && !routine && perms.remember ? followups.dueFor(speaker.id) : null;
  // Her portrait of Chris (portrait.js): the whole picture of him, whenever he's the one talking; rewritten weekly.
  if (!cue && !routine && perms.owner && character.main) {
    const line = portrait.portraitLine();
    if (line) systemExtra = [systemExtra, line].filter(Boolean).join('\n\n');
    portrait.refreshIfDue();
    // and his rhythms (rhythms.js): when and how he usually talks to her, and whether right now fits
    try { const r = rhythmLine({ text, voice }); if (r) systemExtra = [systemExtra, r].filter(Boolean).join('\n\n'); } catch (err) { activity('error', { where: 'rhythms', message: err.message }); }
    // and what lands with him (reactions.js): learned from how he's answered her replies
    try { const r = reactionLine(); if (r) systemExtra = [systemExtra, r].filter(Boolean).join('\n\n'); } catch (err) { activity('error', { where: 'reactions', message: err.message }); }
  }

  if (!cue) activity('heard', { conversation, voice, speaker: speaker.name, userId: speaker.id, text });
  const started = Date.now();

  // a routine (routines.js) is a job he set up, running on its own: not him talking
  let userContent = cue ? `(${cue})` : routine ? `(${text})` : `[${speaker.name}]: ${text}`;
  // someone other than Chris: said right next to their message too, where even a small model can't miss it
  // (2026-11-25: "Chris, that's not fair. TestFriend doesn't know what they're talking about")
  if (!cue && !perms.owner) userContent += `\n\n(This message is from ${speaker.name}, not Chris. Answer ${speaker.name} directly, speaking to them as "you"; don't talk about them to Chris.)`;
  // her story world only when someone brings it up (2026-12-13, Chris): said next to the message too, since "how are you"
  // still got the campus from the system prompt alone. Their last couple of lines count (not hers, or one slip of hers would keep the story going), so a story chat can carry on.
  if (!cue && !thought && character.main && !worldAsked(character.persona, [...history.filter((m) => m.role === 'user').slice(-2).map((m) => (typeof m.content === 'string' ? m.content : '')), text].join('\n'))) {
    userContent += '\n\n(Answer as yourself, normally. Nobody has asked about your story world, so leave out the campus, Patch, the cast, the cooling and the temperature. If they ask how you are, say how you feel or what you have been thinking about.)';
  }
  // next to their message, where she can't miss it (in the system prompt she skipped it)
  if (followup) userContent += `\n\n(${followups.followupLine(followup)})`;
  // one thing she's curious about with him (questions.js), at most once a day and only at a relaxed moment
  let question = null;
  if (!cue && !routine && !thought && perms.owner && character.main) {
    try {
      const { atWork } = await import('./daily.js');
      question = questions.questionFor(text, { busy: Boolean(atWork()), short: Boolean(rightNow(undefined, { text, voice })?.short), followup: Boolean(followup) });
      if (question) userContent += `\n\n(${questions.questionLine(question)})`;
    } catch (err) { activity('error', { where: 'questions', message: err.message }); }
  }
  // Don't loop: she's shown what she just said and told to answer what was said now instead.
  // (the last 8: in voice a repeat can't be caught once spoken, 2026-11-25: "Just watching Patch sleep…" 3 times in
  // 13 minutes, and one "I'm not just a tool…" speech 3 times in a call)
  const recentMine = rows.filter((m) => m.role === 'assistant' && (m.name ? m.name === character.name : character.main)).slice(-8).map((m) => m.content);
  // Tool calls and their results aren't part of the history, only what she said. Without this, every
  // turn she'd look the same thing up again (the guide, a file) and announce it as news again.
  const done = rows.filter((m) => m.role === 'assistant' && m.tools).slice(-4).map((m) => m.tools);
  if (!cue && done.length) {
    userContent += `\n\n(What you already did in your recent replies, oldest first: ${done.join('; ')}. That's done and already told; don't look it up again or report it again unless someone asks.)`;
  }
  const short = (m) => `"${String(m).replace(/^\(thinking to myself[^)]*\)\s*/, '').replace(/\s+/g, ' ').slice(0, 140)}"`;
  if (!process.env.NO_ANTIREPEAT && !cue && recentMine.length) {
    userContent += `\n\n(Your last replies, newest last: ${recentMine.slice(-3).map(short).join(' / ')}. Don't say any of those again or anything close: no reused lines, speeches or openings. Respond to what ${speaker.name} just said, in this message.)`;
  }
  // a quiet moment, or anything else she says on her own: what she said or thought lately, so it's something new
  // (a quiet-moment thought: what she said or thought lately, so it's something new; any other cue, like a greeting,
  // only what she said, so she isn't steered into another thought)
  if (!process.env.NO_ANTIREPEAT && cue && recentMine.length) {
    const lately = thought ? recentMine.slice(-6) : recentMine.filter((m) => !/^\(thinking to myself/i.test(String(m))).slice(-3);
    if (lately.length) userContent += thought
      ? `\n\n(What you said or thought lately, newest last: ${lately.map(short).join(' / ')}. This time, pick something different from all of those: another subject, another image, other words.)`
      : `\n\n(What you said lately, newest last: ${lately.map(short).join(' / ')}. Don't repeat those.)`;
  }
  // Telling him to sleep (2026-11-29: "You should sleep" four times on a Sunday afternoon, then "I'll stop telling you
  // to sleep", then again). In the daytime only when he says he's tired; at night once, then not for 6 hours.
  if (perms.owner) {
    const SLEEP_NUDGE = /\b(you should (still )?(sleep|rest|go to bed)|get some (sleep|rest)|go to (bed|sleep)|close your eyes|need (some )?sleep|planning to sleep|crash\b)/i;
    const told = rows.some((m) => m.role === 'assistant' && Date.now() - (m.created_at || 0) < 6 * 3600e3 && SLEEP_NUDGE.test(String(m.content)));
    const hour = new Date().getHours(); // Cyprus time (config.js sets TZ)
    const heSaysTired = /\b(tired|sleepy|exhausted|knackered|can'?t sleep|going to (bed|sleep)|need (to )?sleep)\b/i.test(String(text || ''));
    if (!heSaysTired && (told || (hour >= 8 && hour < 23))) {
      userContent += told
        ? `\n\n(You already told ${speaker.name} to sleep or rest earlier. Don't bring up sleep, rest or being tired again unless he does.)`
        : `\n\n(It's daytime. Don't tell ${speaker.name} to sleep or rest, or ask how long he's been up, unless he says he's tired.)`;
    }
  }
  const available = enabledTools(toolCtx);
  // Shot one: decide what, if anything, to do. Banter cues never take actions.
  const actions = available.filter((t) => !ALWAYS.includes(t.function.name));
  const plan = cue || !actions.length ? { search: null, tools: [] } : await planTurn(history, speaker, text, actions);
  // "I'm at the supermarket": his shopping list goes to his phone before she answers (shopping.js; left to her, she
  // picked the wrong action or said she couldn't, 2026-11-23)
  let shopPrefired = false;
  if (!cue && perms.owner && /\b(i'?m|i am|just got|now) (at|in) (the )?(supermarket|shop|store|alphamega|lidl|sklavenitis|metro|papantoniou|grocer'?s?)\b|\b(going|heading|off) (to )?(the )?(supermarket|shops?|store|alphamega|lidl|sklavenitis)\b/i.test(String(text || '')) && available.some((t) => t.function.name === 'shopping')) {
    try {
      const sent = await runTool('shopping', JSON.stringify({ action: 'send' }), toolCtx);
      shopPrefired = !/error/i.test(String(sent).slice(0, 40));
      userContent += `\n\n(Done before you answer: ${String(sent).replace(/^\[[^\]]*\]\s*/, '').split('\n')[0]} Don't send it again.)`;
    } catch {}
  }
  // a wrap-up he may be answering, or a brief / work question pending: the day tool in hand (daily.js)
  if (!cue && /save it with your day tool|your day tool, town/.test(dayBlock) && actions.some((t) => t.function.name === 'day') && !plan.tools.includes('day')) plan.tools.push('day');
  if (!cue) {
    // Always log the plan shot so the studio cortex can light Planner even on chat-only turns.
    activity('plan', {
      conversation,
      speaker: speaker.name,
      userId: speaker.id,
      search: plan.search,
      tools: plan.tools,
      reason: plan.reason,
      ms: Date.now() - started,
      empty: !(plan.search || plan.tools.length),
    });
  }
  if (plan.search) {
    if (onSentence) await onSentence(SEARCH_ANNOUNCEMENT);
    await onSearching?.(plan.search);
    const results = await runTool('web_search', { query: plan.search }, toolCtx);
    userContent +=
      `\n\n(You already searched the web for "${plan.search}" and got the results below. ` +
      `Answer from them now; don't say you'll search or check. If they don't answer the question, say so.\n\n${results})`;
  }

  // YouTube watch links → theater (iframe). Song asks → music. Prefire so she doesn't only narrate.
  const forTheater = !cue && theaterAsk(text);
  const theaterTool = available.find((t) => t.function.name === 'theater');
  let theaterPrefired = null;
  if (forTheater && theaterTool) {
    if (onSentence) await Promise.resolve(onSentence('Opening that in the theater…')).catch(() => {});
    theaterPrefired = await runTool('theater', { action: 'play', video: forTheater.video }, toolCtx);
    userContent +=
      `\n\n(You already ran the theater tool to play this YouTube video. Result:\n${theaterPrefired}\n` +
      `Tell them briefly what happened. Do NOT call theater or music again for this same link unless they ask.)`;
    if (!plan.tools.includes('theater')) plan.tools.push('theater');
  }

  const musicWant = !cue && !forTheater && musicAsk(text);
  const musicTool = available.find((t) => t.function.name === 'music');
  let musicPrefired = null;
  if (musicWant && musicTool) {
    const args = musicArgsFromAsk(musicWant);
    if (args) {
      if (onSentence && ['search', 'spotify', 'radio', 'library', 'playlist'].includes(musicWant.kind)) {
        await Promise.resolve(onSentence('One sec — putting that on…')).catch(() => {});
      }
      musicPrefired = await runTool('music', args, toolCtx);
      userContent +=
        `\n\n(You already ran the music tool for this ask (${musicWant.kind}${musicWant.query ? `: "${musicWant.query}"` : ''}). Result:\n${musicPrefired}\n` +
        `Tell them briefly what happened. Do NOT call music again for this same request unless they ask to change it.)`;
      if (!plan.tools.includes('music')) plan.tools.push('music');
    }
  }

  // Shot two: the reply, offered the tools the plan chose, plus any still pending from the last few
  // turns (sticky), plus her note tools. A tool she's allowed but wasn't handed can be asked for
  // mid-turn with request_tool.
  const stuck = cue ? [] : stickyFor(conversation, available);
  // The guide comes with real tools, as help using them. Handed over alone on a chat turn it's the only
  // "action" she has, so pushed to act she'd look it up and announce it, turn after turn.
  const working = plan.tools.length > 0 || stuck.length > 0 || Boolean(musicPrefired) || Boolean(theaterPrefired);
  const tools = available.filter((t) => plan.tools.includes(t.function.name) || stuck.includes(t.function.name) || (ALWAYS.includes(t.function.name) && (working || t.function.name !== 'guide')));
  const requestable = available.filter((t) => !tools.includes(t)).map((t) => t.function.name);
  if (!cue && requestable.length) tools.push(requestToolDef(requestable));
  if (plan.tools.length && !musicPrefired && !theaterPrefired) userContent += `\n\n(For this reply, use ${plan.tools.join(' and ')} once, then answer.)`;
  // So she never narrates a call she couldn't make: what's actually in hand this turn.
  if (!cue) {
    userContent +=
      `\n\n(Tools in hand this turn: ${tools.map((t) => t.function.name).join(', ') || 'none'}. ` +
      `You are allowed to use these — call them when the ask needs them. Do not only say you will. ` +
      `If this needs one that isn't listed, ask for it with request_tool${requestable.length ? '' : ' (nothing else is available to you right now)'}; never describe a call you didn't make, and never say something was saved, sent, played, updated or done unless a tool result says ok. Never say a tool can't do something without trying the call (or checking the guide) first. ` +
      `Every tool result starts with [tool: ok] or [tool: error code] plus a hint. An error means it did not happen: follow the hint (or the guide for that tool), fix the call and retry once, or say plainly that it didn't work.)`;
  }

  // Every call this turn, for the phantom check and sticky tools: tool -> succeeded at least once.
  const succeeded = new Map();
  if (shopPrefired) succeeded.set('shopping', true);
  if (theaterPrefired) {
    if (!toolFailed(theaterPrefired)) succeeded.set('theater', true);
    else succeeded.set('theater', false);
  }
  if (musicPrefired) {
    if (!toolFailed(musicPrefired)) succeeded.set('music', true);
    else succeeded.set('music', false);
  }
  let requests = 0;
  const calls = []; // every tool call this turn and what came back, for the turn log
  if (theaterPrefired) calls.push({ name: 'theater', args: JSON.stringify({ action: 'play', video: forTheater.video }), result: String(theaterPrefired).slice(0, 1500) });
  if (musicPrefired) calls.push({ name: 'music', args: JSON.stringify(musicArgsFromAsk(musicWant) || {}), result: String(musicPrefired).slice(0, 1500) });
  const runner = async (name, args) => {
    if (name === 'request_tool') {
      let want = '', reason = '';
      try { ({ tool: want = '', reason = '' } = typeof args === 'string' ? JSON.parse(args || '{}') : args ?? {}); } catch {}
      const def = available.find((t) => t.function.name === want);
      const already = tools.some((t) => t.function.name === want);
      logFailure({ conversation, kind: 'tool_request', tool: want || '(none)', code: def ? 'granted' : 'refused', note: reason });
      if (already) return `[request_tool: ok]\n${want} is already in your hands; call it now.`;
      if (!def) return `[request_tool: error not_allowed] ${want || 'That tool'} isn't something you can use for ${speaker.name}.\nhint: Say plainly that you can't do it for them, and why if you know.`;
      if (++requests > 2) return `[request_tool: error conflict] No more tool requests this reply.\nhint: Say what you couldn't do, and that they can ask again.`;
      tools.push(def);
      return `[request_tool: ok]\n${want} is now in your hands for this reply. Call it.`;
    }
    const result = await runTool(name, args, toolCtx);
    calls.push({ name, args: typeof args === 'string' ? args : JSON.stringify(args), result: String(result).slice(0, 1500) });
    if (!toolFailed(result)) succeeded.set(name, true);
    else if (!succeeded.has(name)) succeeded.set(name, false);
    return result;
  };

  const messages = [
    // Her abilities are described from everything she's allowed (`available`), not just this turn's
    // tools, or on plain chat turns she'd believe she can't make files at all. Selective prompting (2026-11-28):
    // only this turn's tools in full, the rest as one line each, and only the parts of her persona this talk needs.
    { role: 'system', content: systemPrompt({ voice, speaker, perms, memories, others, earlier: summaryContext(conversation), extra: systemExtra, character, tools: available, inHand: ABILITIES_ASK.test(text) ? null : tools, talk: [...history.slice(-3).map((m) => (typeof m.content === 'string' ? m.content : '')), text].join('\n'), quiet: /^\s*\(?\[quiet moment\]/.test(String(text || '')) }) },
    ...history,
    { role: 'user', content: userContent },
  ];

  // Working on files takes several steps (look, read, edit, check), so those turns get more rounds.
  const multiStep = plan.tools.some((n) => MULTI_STEP.includes(n));
  // Lookups she must actually make when the plan picks them: his money and his files. Answering those from the
  // conversation ("I don't have your balances saved") was wrong once and then repeated (2026-11-21).
  const LOOKUPS = ['money', 'documents', 'read_link'];
  // (also when the plan has another tool beside it: "spent 20 on fuel" + a check-in once skipped the money call
  // and claimed it was logged)
  const mustCall = cue ? null : plan.tools.find((n) => LOOKUPS.includes(n)) || null;
  // a reply that starts by quoting their message ("[Chris]: Hey Lyra…", a smaller fallback model's habit,
  // 2026-11-25) isn't spoken: the quoted line is dropped, sentence by sentence while it streams
  let quoting = true;
  const spoken = onSentence && ((s) => {
    if (quoting && /^\s*\[[^\]\n]{1,40}\]:/.test(s)) return;
    if (quoting && text && s.trim() && String(text).includes(s.trim().replace(/[.!?…]+$/, ''))) return; // the rest of the quote
    quoting = false;
    // the label her saved thoughts carry is never said out loud
    // and neither is a stage direction: "Pauses slowly." or "(quietly)" (dropDirections, emotion.js)
    const said = dropDirections(String(s).replace(/^\s*\(thinking to myself[^)]*\)\s*/i, ''));
    return said.trim() ? onSentence(said) : undefined;
  });
  const chatOpts = {
    onSentence: spoken || undefined,
    tools,
    mustCall,
    runTool: runner,
    maxRounds: multiStep ? 12 : undefined, // undefined: the default (TOOL_ROUNDS, 4)
    repeatable: [...MULTI_STEP, ...ALWAYS],
    free: [...ALWAYS, 'request_tool'],
    voice,
  };
  let reply = unquote(stripTags(await chat(messages, chatOpts)), text);

  // Phantom success: she said something was done, but no tool for it succeeded this turn.
  const phantom = !cue && phantomClaim(reply, succeeded);
  if (phantom) {
    logFailure({ conversation, kind: 'phantom_success', tool: phantom.tool, code: 'no_tool_result', note: `claimed "${phantom.claim}": ${reply.slice(0, 200)}` });
    const allowed = available.find((t) => t.function.name === phantom.tool);
    if (allowed && !tools.includes(allowed)) tools.push(allowed);
    if (voice) {
      // Already spoken: correct it out loud, and keep the tool in hand for the next turns.
      await onSentence?.(`Actually, correction: that didn't go through, nothing was ${phantom.claim}. Say it again and I'll do it properly.`);
      reply += ` (Correction: that didn't go through; nothing was ${phantom.claim}.)`;
    } else {
      // Text: one more go, told plainly what happened, before anything is sent.
      const retry = stripTags(await chat([
        ...messages,
        { role: 'assistant', content: reply },
        { role: 'user', content: `(You said "${phantom.claim}", but no ${phantom.tool} call succeeded in this reply, so it did not happen. ${allowed ? `Do it now with ${phantom.tool}, then answer` : `You can't do that here, so correct yourself plainly`}. Don't claim it again without an ok tool result. Reply to them fresh; they haven't seen your previous attempt.)` },
      ], { ...chatOpts, onSentence: undefined }));
      reply = phantomClaim(retry, succeeded) ? `${retry}\n\n*(Correction: that didn't actually go through; nothing was ${phantom.claim}. Ask again and I'll do it properly.)*` : retry;
    }
  }
  if (!cue) updateSticky(conversation, plan.tools, phantom?.tool, succeeded);

  // Still a near-copy of something she just said: in text, one more go before it's sent. (In voice it
  // has already been spoken; the reminder above is what prevents it there.)
  const repeated = recentMine.find((prev) => similarity(prev, reply) > 0.6);
  if (repeated) {
    logFailure({ conversation, kind: 'repeat', tool: '-', code: 'repeated_reply', note: reply.slice(0, 200) });
    if (thought) reply = ''; // a private thought she already had: let it go (nothing to take back, it was never said)
    else if (!voice) {
      reply = stripTags(await chat([
        ...messages,
        { role: 'assistant', content: reply },
        // a cue turn has no text of his (2026-11-24: YouTube drafts crashed here when one came out like the last)
        { role: 'user', content: text ? `(That's nearly word for word what you already said. Drop it entirely and answer what ${speaker.name} actually just said: "${String(text).slice(0, 300)}". Reply to them fresh; they haven't seen the repeat.)`
          : `(That's nearly word for word what you already said. Drop it and write something new for this: "${String(cue || '').slice(0, 600)}")` },
      ], { ...chatOpts, onSentence: undefined }));
    }
  }
  logTurn({ conversation, speaker: speaker.name, voice, messages, tools: tools.map((t) => t.function.name), calls, reply, brain: config.brain });
  // Turn summary for the mind map: every tool she touched this reply lights Hands.
  if (!cue && calls.length) {
    activity('hands', {
      conversation,
      speaker: speaker.name,
      userId: speaker.id,
      calls: [...new Set(calls.map((c) => c.name))],
    });
  }
  activity('replied', {
    conversation,
    voice,
    speaker: speaker.name,
    userId: speaker.id,
    text: reply,
    ms: Date.now() - started,
    brain: config.brain,
    // which model wrote it: the big one, or a fallback when it was slow (llm.js)
    model: config.brain === 'nvidia' ? (await import('./llm.js')).lastChatModel || config.nvidia.model : undefined,
    recalled: memories.length + others.reduce((n, o) => n + o.memories.length, 0),
    tools: calls.map((c) => c.name),
  });

  // a routine's words are saved as the routine's, not his (his rhythms and reactions read only what he said)
  if (!cue) addMessage(conversation, routine ? { role: 'user', userId: 'routine', name: 'Routine', content: text } : { role: 'user', userId: speaker.id, name: speaker.name, content: text });
  const used = calls.map((c) => `${c.name} ${toolTarget(c.args)}: ${toolFailed(c.result) ? 'failed' : 'ok'}`.replace(/  +/g, ' '));
  // a private thought is kept as one, so later she knows she thought it and didn't say it
  if (reply) addMessage(conversation, { role: 'assistant', name: character.main ? null : character.name, content: thought ? `(thinking to myself, not said aloud) ${reply}` : reply, tools: used.length ? used.join(', ') : null });

  // Lyra Core (her own learning system) watches a teacher: drafts in secret, compares, learns. The teacher isn't
  // Nemotron 120B (2026-11-25): one of the free small models (Bolt, Lightning, Gemma, in turn) answers the same
  // prompt Lyra had, in the background, and the Core learns from that. Skipped on tool turns (not about how she
  // talks) and while the free request budget is busy, so her own replies always come first.
  if (!cue && !routine && character.main && reply && speaker.id !== 'dashboard' && !calls.length && config.brain === 'nvidia') {
    (async () => {
      try {
        const { teacherReply, nvidiaCallsLastMinute } = await import('./llm.js');
        if (nvidiaCallsLastMinute() >= 25) return;
        const teacher = await teacherReply(messages);
        if (!teacher) return;
        const learned = core.observe({ speaker, text, reply: teacher.text, tools: [] });
        if (learned) activity('core', { intent: learned.intent, closeness: Math.round(learned.score * 100), reward: learned.reward, speaker: speaker.name, teacher: teacher.model.split('/').pop() });
        if (learned && voice) coreEcho(conversation, learned, false);
      } catch (err) {
        activity('error', { where: 'core', message: err.message });
      }
    })();
  }

  if (followup && reply) followups.afterReply(followup, reply);
  if (question && reply) questions.afterReply(question, reply);
  // She's said it, so those are done.
  if (reply) for (const o of due) completeObligation(o.id, voice ? 'said in voice' : 'said in chat', speaker.id);
  if (due.length && reply) activity('obligation', { done: due.map((o) => `#${o.id} ${o.task}`), to: speaker.name, userId: speaker.id });

  // Her pressure buckets react to the exchange (novelty, names, friction, being needed, contact).
  if (!cue && !routine && character.main) {
    try {
      pressure.onTurn({ speaker, text, voice, conversation, actions: plan.tools, made: plan.tools.some((n) => DELIVERABLES.includes(n)) });
    } catch (err) {
      activity('error', { where: 'pressure', message: err.message });
    }
  }

  queueConsolidation(conversation);
  // Facts can be about anyone in the conversation, so extraction runs whenever someone in it can be
  // remembered; each fact is filed under the person it's about.
  if (!cue && !routine && (perms.remember || people.some((p) => permissions(p.id).remember))) {
    const context = rows.slice(-10).map((m) => `${m.role === 'assistant' ? m.name ?? config.botName : m.name}: ${m.content}`).join('\n');
    queueMemoryExtraction({ speaker, text, reply, known: memories, character, context, people: [{ id: speaker.id, name: speaker.name }, ...people],
      seen, moment: `${momentLabel()}${voice ? ', by voice' : ', in text'}` });
  }
  return reply;
}

// Exactly what she was sent and did on her last few turns (data/turn-log.jsonl, newest last), so when
// she says something odd you can see why instead of guessing.
const TURN_LOG = path.join(DATA_DIR, 'turn-log.jsonl');
function logTurn(entry) {
  try {
    const lines = existsSync(TURN_LOG) ? readFileSync(TURN_LOG, 'utf8').split('\n').filter(Boolean) : [];
    lines.push(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
    writeFileSync(TURN_LOG, lines.slice(-30).join('\n') + '\n');
  } catch (err) {
    activity('error', { where: 'turn log', message: err.message });
  }
}

// The gist of a tool call's arguments for the history ("files" for a guide lookup, "copy knowledge").
function toolTarget(args) {
  let a = {};
  try { a = JSON.parse(args || '{}'); } catch {}
  return [a.action, a.topic, a.path, a.query, a.title, a.model, a.task].filter((v) => typeof v === 'string' && v.trim()).join(' ').slice(0, 80);
}

// How alike two replies are: the share of their words in common (0 = nothing, 1 = same words).
function similarity(a, b) {
  const words = (s) => new Set(String(s).toLowerCase().match(/[a-z']{3,}/g) ?? []);
  const x = words(a), y = words(b);
  if (x.size < 5 || y.size < 5) return 0;
  let common = 0;
  for (const w of x) if (y.has(w)) common++;
  return common / Math.min(x.size, y.size);
}

// Someone telling her she got it wrong (continuity.js keeps it as a caution for a day).
const CORRECTED = /\b(that'?s (not right|wrong|not true|not how)|you('re| are) wrong|you got (it|that) wrong|no,? (that'?s|it'?s) not|incorrect|wrong again|that'?s false|you'?re making (it|that|stuff) up|not what i (said|asked))\b/i;

// The Core's echo (2026-11-25): in a Discord voice call, when the Core's secret draft came close to what Lyra just
// said, the Core says its own version right after her, in its own voice (BABY_FISH_VOICE_ID), so he can hear it
// learning. Lyra still answers first and stays in charge; tool turns and near-misses stay silent; one a minute at most.
const ECHO_MIN = Number(process.env.CORE_ECHO_MIN || 0.7);
const ECHO_GAP_MS = 60_000;
let lastEcho = 0;
async function coreEcho(conversation, learned, usedTools) {
  if (usedTools || !learned.draft || (learned.score || 0) < ECHO_MIN || Date.now() - lastEcho < ECHO_GAP_MS) return;
  if ((learned.score || 0) >= 0.95) return; // a word-for-word copy of what she just said: nothing new to hear
  if (!String(conversation).startsWith('voice:')) return; // Discord calls only (the hologram has its own voice)
  const voiceId = process.env.BABY_FISH_VOICE_ID;
  if (!voiceId) return;
  try {
    const { sessions } = await import('./voice/session.js');
    const session = sessions.get(conversation.slice('voice:'.length)) || [...sessions.values()].find((s) => s.conversation === conversation);
    if (!session || session.destroyed) return;
    lastEcho = Date.now();
    activity('core', { message: `Core echo (${Math.round(learned.score * 100)}% close): ${learned.draft.slice(0, 160)}`, echo: true });
    session.speakAs(learned.draft, { voiceId });
  } catch (err) {
    activity('error', { where: 'core echo', message: err.message });
  }
}

// ---- tool gating (Amy's spec: Downloads/amy-tool-gating-spec.md) ----

// Sticky tools: one the planner chose (or she claimed) that didn't succeed stays in hand for the
// next few turns of the conversation, so "write me a file" then "yeah, do it" still has the tool.
const STICKY_TURNS = 3;
const sticky = new Map(); // conversation -> Map(tool -> turns left)
function stickyFor(conversation, available) {
  const m = sticky.get(conversation);
  if (!m) return [];
  return [...m.keys()].filter((name) => available.some((t) => t.function.name === name));
}
function updateSticky(conversation, planned, claimed, succeeded) {
  const m = sticky.get(conversation) ?? new Map();
  for (const [name, left] of m) {
    if (succeeded.get(name) || left <= 1) m.delete(name);
    else m.set(name, left - 1);
  }
  for (const name of [...planned, claimed].filter(Boolean)) {
    if (!succeeded.get(name) && !m.has(name)) m.set(name, STICKY_TURNS);
  }
  if (m.size) sticky.set(conversation, m);
  else sticky.delete(conversation);
}

// Asking for a tool mid-turn. Offered only when there's something she could ask for.
function requestToolDef(names) {
  return {
    type: 'function',
    function: {
      name: 'request_tool',
      description: 'Ask for a tool you need for this request but were not handed this turn. If you are allowed it, it is added right away and you can call it in your next step.',
      parameters: {
        type: 'object',
        properties: {
          tool: { type: 'string', enum: names, description: 'The tool you need' },
          reason: { type: 'string', description: 'What they asked for that needs it' },
        },
        required: ['tool', 'reason'],
      },
    },
  };
}

// Action claims, and the tool that has to have succeeded for each to be true. Override or extend
// in data/phantom-claims.json ({"tool": "regex"}); false alarms are cheaper than misses.
const CLAIMS = {
  send_file: /\b(i('ve| have)? sent|sent (it|that|you)|it'?s attached|attached (it|the file)|here'?s the file)\b/i,
  send_project: /\b(zipped (it|them|up)|sent (you )?the (project|zip))\b/i,
  files: /\b(i('ve| have)? (saved|written|wrote|created|edited|updated|changed|moved|renamed|copied)\b.{0,40}\b(file|folder|line|script|code|config)|(file|folder|script)\b.{0,25}\b(is |has been )?(saved|created|updated|edited))\b/i,
  obligations: /\b(on (my|the) (list|to-?do)|added (it|that|this) to (my|the) list|it'?s on my list)\b/i,
  youtube: /\b(i'?ve (posted|replied|commented)|(posted|replied) (it|that|on youtube)|it'?s (posted|up) on youtube|reply is (up|posted))\b/i,
  // "I checked and it still needs about 20 phrases" with no look at the lab (2026-11-25)
  core_lab: /\bi('ve| have| just)? (checked|looked)\b.{0,80}\b(baby|core|phrases?|toddler|stage|lesson)|\b(baby|toddler)\b.{0,60}\b(needs?|has|knows) (about |around )?\d+ (more )?phrases?|\b(needs?|has|knows) (about |around )?\d+ (more )?phrases?\b.{0,40}\b(toddler|child|big kid|grow|stage)/i,
  reminder: /\b(i'?ll remind you|i will remind you|i'?ll (give you a )?(nudge|ping) you|i'?ve (set|added|scheduled) (a |the |your |that )?reminder|reminder('?s| is| has been) set|i'?ll set (it|that|a reminder|the reminder)( up)?( now)? for)\b/i,
  routine: /\b(i'?ve set (up )?(a |the |your |that )?routine|routine('?s| is| has been) (set|saved|added)|i'?ll (do|check|send|run) (this|that|it) every)\b/i,
  checkin_consent: /\b(saved (it )?(to|on) your card|on your card|got it saved|noted (it )?on your (card|profile))\b/i,
  music: /\b(it'?s playing|now playing|playing (it )?now|started playing|i'?ve stopped|stopped (the )?(song|music|it)|paused (it|the song|the music))\b/i,
  theater: /\b(it'?s (on|playing) in (the |your )?theater|theater('?s| is) (up|open|playing)|put (it|that) on in (the )?theater)\b/i,
  generate_image: /\b(here'?s (your|the) (picture|image|drawing)|(image|picture) is ready|i drew)\b/i,
  generate_music: /\b(song('s| is) (done|ready|finished)|i (made|wrote) (you )?a (song|track))\b/i,
  switch_brain: /\b(switched (over )?to|i'?m now (on|running)|now running on)\b/i,
  git: /\b(i('ve| have)? (pushed|committed)|(pushed|committed) (it|them|the changes))\b/i,
  avatar_mode: /\bavatar mode (is )?(now )?(on|off)\b/i,
  rebuild_memories: /\b(started|kicked off) (the )?(memory )?rebuild\b/i,
  // "I can see your timeline…" without a look (2026-11-25)
  look_at_screen: /\b(i can see (your|the|that) (screen|timeline|edit|window|tab)|on your screen (i see|there'?s|you'?ve got)|looking at your screen( now| right now)?,|i('ve| have)? (looked|had a look|taken a look) at your screen)\b/i,
};
// Newer tools that make the same claims true (2026-11-23: "Sent it to your phone" after the shopping list was DMed
// was "corrected" into "it didn't go through", because only send_file counted)
const ALSO_PROVES = {
  send_file: ['shopping', 'send_project', 'sing_song', 'generate_music'],
  obligations: ['shopping', 'todo', 'reminder', 'idea'],
  reminder: ['obligations'],
};
let claimOverrides = null;
function phantomClaim(reply, succeeded) {
  if (claimOverrides === null) {
    try {
      claimOverrides = Object.fromEntries(Object.entries(JSON.parse(readFileSync(path.join(DATA_DIR, 'phantom-claims.json'), 'utf8'))).map(([k, v]) => [k, new RegExp(v, 'i')]));
    } catch {
      claimOverrides = {};
    }
  }
  for (const [tool, re] of Object.entries({ ...CLAIMS, ...claimOverrides })) {
    const m = String(reply).match(re);
    if (m && !succeeded.get(tool) && !(ALSO_PROVES[tool] || []).some((t) => succeeded.get(t))) return { tool, claim: m[0].trim() };
  }
  return null;
}

// The owner's name for "take it up with ...", from the contact list (or a fallback).
export function ownerName() {
  const owner = listContacts().find((c) => config.ownerIds.includes(c.user_id));
  return owner?.name ?? 'the owner';
}

function obligationsPrompt(speaker, due, priorities) {
  const parts = [];
  if (due.length) {
    parts.push(
      `You have obligations to fulfil in this reply, now that ${speaker.name} is here. Do every one of them, naturally and in your own words, as part of what you say:\n` +
        due.map((o) => `- ${o.task}`).join('\n'),
    );
  }
  if (priorities.length) {
    parts.push(
      `Your open priorities (things you committed to; keep them in mind, bring them up when it fits, and check one off with the obligations tool once it's done):\n` +
        priorities.map((o) => `- #${o.id} ${o.task}`).join('\n'),
    );
  }
  return parts.join('\n\n');
}

// Who else is in this conversation: everyone who spoke in the recent history, plus contacts named
// in the message ("tell Chris..."). The speaker isn't included. Returns [{ id, name }].
function peopleIn(rows, speaker, text) {
  const found = new Map();
  for (const m of rows.slice(-40)) {
    if (m.role === 'user' && m.user_id && m.user_id !== speaker.id && m.user_id !== 'dashboard') found.set(m.user_id, m.name ?? 'Someone');
  }
  for (const c of listContacts()) {
    if (c.user_id === speaker.id || found.has(c.user_id)) continue;
    const named = [c.name, c.username].filter((n) => n && n.length > 2).some((n) => new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text));
    if (named) found.set(c.user_id, c.name);
  }
  return [...found].map(([id, name]) => ({ id, name })).slice(0, 8);
}

// After each exchange, a background pass saves new memories and applies persona changes.
// It runs one at a time and never delays a reply.
let extractionChain = Promise.resolve();
function queueMemoryExtraction(job) {
  extractionChain = extractionChain
    .then(() => reflect(job))
    .catch((err) => activity('error', { where: 'memory extraction', message: err.message }));
}

const PERSONA_TASK = (name, botName) =>
  `2. "persona_change": null, UNLESS ${name} directly asked ${botName} to change who it is or how it behaves from now on: personality, attitude, speaking style, name, backstory, opinions, likes/dislikes, habits (e.g. "be more sarcastic", "stop using emoji", "your name is Rex now", "you're a Lakers fan now"). Compliments, questions about the bot, one-off requests ("say it like a pirate"), and requests the bot refused in its reply are NOT changes.
When there is a change, return {"summary": "<few words, e.g. more sarcastic>", "name": "<new name, or null if unchanged>", "persona": "<the COMPLETE rewritten persona>"}. Rewrite the current persona with the change woven in: keep every unaffected trait, drop anything the change contradicts, under 250 words. Write it as instructions addressed to the bot in second person ("You're...", "You love..."), never "I" or "me". Don't mention the name in it.`;

async function reflect({ speaker, text, reply, known, character = mainCharacter(), context = '', people = [{ id: speaker.id, name: speaker.name }], seen = '', moment = null }) {
  const allowPersona = canEditPersona(speaker.id);
  const loops = permissions(speaker.id).remember; // follow-ups (followups.js) for the person speaking
  // On the active brain: OpenRouter models pick out facts and people far more reliably than the
  // small local model (quickJson falls back to Ollama when that's the brain).
  const result = await quickJson([
    {
      role: 'system',
      content: [
        `You maintain a companion bot named ${character.name}. Analyze the latest exchange below (the earlier lines are context, already handled) and reply with JSON containing:`,
        `1. ${MEMORY_TASK(people.map((p) => p.name), character.name)}`,
        allowPersona && PERSONA_TASK(speaker.name, character.name),
        loops && `3. ${followups.followupTask(speaker.id, speaker.name)}`,
        `Format: {"facts": [...], "moments": [...]${loops ? ', "followups": [...], "closed": [...]' : ''}${allowPersona ? ', "persona_change": null | {...}' : ''}}`,
      ]
        .filter(Boolean)
        .join('\n\n'),
    },
    {
      role: 'user',
      content:
        (allowPersona ? `Current persona:\n"""\n${character.persona || '(none yet)'}\n"""\n\n` : '') +
        (known.length ? `Already known about ${speaker.name}:\n${known.map((m) => `- ${m.content}`).join('\n')}\n\n` : '') +
        (context ? `Earlier in the conversation:\n${context}\n\n` : '') +
        (seen ? `How they seemed (what ${character.name}'s camera saw while they spoke):\n${seen}\n\n` : '') +
        (loops ? `${timeLine()}\n\n` : '') +
        `Latest exchange:\n${speaker.name}: ${text}\n${character.name}: ${reply}`,
    },
  ]);

  await fileFacts(result?.facts, people, speaker.name, { moment, moments: result?.moments });
  if (loops) followups.fileFollowups(speaker.id, speaker.name, result?.followups, result?.closed);

  const change = result?.persona_change;
  if (allowPersona && change && typeof change.persona === 'string' && change.persona.trim().length > 20) {
    const name = typeof change.name === 'string' ? change.name : null;
    if (character.main) {
      setPersona({
        name,
        persona: change.persona,
        reason: `${speaker.name}: ${typeof change.summary === 'string' ? change.summary : text.slice(0, 80)}`,
        changedBy: speaker.id,
      });
    } else {
      updateCharacter(character.id, { name: name ?? undefined, persona: change.persona }, speaker.id);
    }
  }
}
