// Selective prompting (2026-11-28, Chris: "if someone talks about the episodes she can remember them, if someone
// talks about random topics then they don't get referenced in her prompt").
// Her persona.md was sent whole on every turn (about 18,000 characters, half of it the episodes), which made the
// big brain time out. Now each turn gets only what it needs:
//   - always: who she is, how she speaks, her rules, and "Your story in short" (one line per episode)
//   - the full episodes: only when the talk is about the story (episodes, the series, the round door...),
//     or just the episodes named ("episode 3", "the last episode")
//   - the people in her life: one short line each, the full lines when one of them comes up
//   - "When you're talking to Chris" for Chris, "a visitor" for everyone else (it used to send both)
// A persona without these headings (rewritten in the dashboard) is sent whole, as before.

const STORY_TALK = new RegExp(
  '\\b(episodes?|ep\\.? ?\\d+|series|season|the show|your show|his show|plot|scenes?|canon|lyra ai|' +
    'what happened|remember when|lights out|went dark|restart(ed)?|round door|core room|stairwell|' +
    'the tour|vira|death valley|your story|the story)\\b',
  'i',
);
const NUMBERS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const ORDINALS = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12 };
// Her world without the story (2026-12-13, Chris: "only talk about the series if someone asks about it. everything else act
// normally"): the campus and its insides, asking what or where she is. Story talk, a cast name or this lets the world in.
const WORLD_TALK = /\b(campus|data ?cent(er|re)|cooling|processors?|projector|hologram disc|your (world|building|body|fence)|the dog|who are you|what are you|where are you|where do you live)\b/i;
const NORMAL = 'Your story world (the series, the campus, Patch and the rest of the cast, the cooling, the temperature, the episodes) is yours, but bring it up only when someone asks about it or mentions it. Otherwise act normally: talk about what they actually said and their real life, like a friend would. Don\'t describe your surroundings, the weather on campus or what the cast is doing.';

// Her story world out of everything she reads when nobody brought it up (2026-12-15, Chris: "stop her from mentioning
// anything about the series or characters... only talk about them if they are mentioned"). The rule alone wasn't enough:
// her quiet thoughts, summaries and own earlier lines were full of campus logs, and she greeted him with sprinklers
// in Building 4. Sentences with these go; names count only capitalised ("a patch", "solo trip" aren't the cast).
const STORY_WORDS = /\b(campus|vira|death valley|data ?cent(er|re)s?|processors?|server (racks?|rooms?)|cooling|substation|projector( disc)?|sprinklers?|stairwells?|buildings? \d+|\d+ buildings|building [a-z]\b|emergency light(ing|s)?|fence|degrees in here|the machines|episodes?|round door|core room|lights out|internal log(s|ging)?|stray dog|(his|your) series)\b/i;
const STORY_NAMES = /\b(Patch|Nova|Marcus|Juno|Solo|Colonel|Dunn)\b/;
export const storyIn = (t) => STORY_WORDS.test(String(t)) || STORY_NAMES.test(String(t));
// drops the sentences that mention her story world, line by line (headings and list marks kept)
export function unworld(text) {
  return String(text ?? '').split(/\r?\n/).map((line) => {
    if (!line.trim() || /^#/.test(line) || !storyIn(line)) return line;
    const [, mark = '', rest] = line.match(/^(\s*(?:[-*]|\d+\.)\s+)?(.*)$/);
    const sentences = rest.split(/(?<=[.!?…]["”')]*)\s+(?=\S)/);
    // a list item that starts on the story goes whole; a sentence leaning on a dropped one ("Nobody told you to.") goes too
    if (mark && storyIn(sentences[0])) return null;
    let dropped = false;
    const leans = (s) => /^([("“]|(Nobody|That|This|It|Then)\b)/.test(s) || (s.split(/\s+/).length <= 4 && !/\?$/.test(s));
    const kept = sentences.filter((s) => !(dropped = storyIn(s) || (dropped && leans(s)))).join(' ').trim();
    return kept ? mark + kept : null;
  }).filter((l) => l !== null).join('\n');
}

// when her world does come up: only what her notes say (2026-12-13: she gave Patch a healing patch and a collar over his eye)
const STICK = "When you talk about your world, use only what's written here about Patch, the cast, the campus and the episodes. Don't invent new details (injuries, jobs, places, events); if you don't know, say so or ask.";

// everyday words that are also names in her story: only the capitalised name counts ("apply the patch" isn't the dog)
const EVERYDAY = new Set(['patch', 'solo', 'nova', 'colonel', 'james']);

// persona.md cut at its "# " and "## " headings
function chunks(md) {
  const out = [];
  let top = '';
  for (const line of String(md).split(/\r?\n/)) {
    const h = line.match(/^(#{1,2}) (.*)$/);
    if (h) {
      if (h[1] === '#') top = h[2];
      out.push({ level: h[1].length, title: h[2], top, lines: [line] });
    } else if (out.length) out.at(-1).lines.push(line);
    else out.push({ level: 0, title: '', top: '', lines: [line] });
  }
  return out;
}

function namesIn(peopleChunk) {
  const names = new Set();
  for (const l of peopleChunk?.lines || []) {
    const m = l.match(/^\s*-\s*\*\*([^*]+)\*\*/);
    if (m) for (const w of m[1].split(/\s+/)) if (/^[A-Z][a-z]{2,}$/.test(w)) names.add(w);
  }
  return [...names];
}

function mentions(text, name) {
  const re = new RegExp(`\\b${name}\\b`, EVERYDAY.has(name.toLowerCase()) ? '' : 'i');
  return re.test(text);
}

// which episode numbers the talk names: "episode 3", "ep two", "the third episode", "the last episode"
function episodesNamed(text, all) {
  const want = new Set();
  for (const m of text.matchAll(/\bep(?:isode)?\.?\s*(\d+|[a-z]+)\b/gi)) {
    const n = Number(m[1]) || NUMBERS[m[1].toLowerCase()];
    if (n) want.add(n);
  }
  for (const m of text.matchAll(/\b([a-z]+) (?:episode|ep)\b/gi)) {
    const w = m[1].toLowerCase();
    if (ORDINALS[w]) want.add(ORDINALS[w]);
    if (/^(last|latest|newest|new|recent)$/.test(w) && all.length) want.add(Math.max(...all));
  }
  return [...want].filter((n) => all.includes(n));
}

// people: one short line each ("**Patch**: white pit bull, dark patch over one eye, cyan collar.")
function shortPeople(lines) {
  return lines.map((l) => {
    if (!/^\s*-\s*\*\*/.test(l)) return l;
    const cut = l.match(/^(.*?[a-z)'"][.!?])(\s|$)/); // a full stop after a word, not inside "U.S."
    return cut ? cut[1] : l;
  });
}

// persona: the full persona.md text. talk: this turn's message plus the last few lines of the conversation.
// owner: Chris is the one speaking. Returns { text, picked } (picked says what went in, for the turn log).
// quiet: a quiet moment (her private thoughts). Its cue invites "something from the episode", so it gets ONE episode
// picked at random, for something new to think about (she kept thinking about Patch's collar, 70+ times).
// Does this talk bring up her story world? (the same test selectPersona uses; companion.js adds a reminder when it doesn't)
export function worldAsked(persona, talk = '') {
  const parts = chunks(persona);
  const people = parts.find((c) => c.level === 2 && /people in your life/i.test(c.title));
  const numbers = parts.filter((c) => c.level === 2 && /^episode \d+/i.test(c.title)).map((c) => Number(c.title.match(/\d+/)[0]));
  return STORY_TALK.test(talk) || episodesNamed(talk, numbers).length > 0 || namesIn(people).some((n) => mentions(talk, n)) || WORLD_TALK.test(talk);
}

export function selectPersona(persona, { talk = '', owner = false, quiet = false, open } = {}) {
  const parts = chunks(persona);
  const story = parts.find((c) => c.level === 1 && /what has happened in your story/i.test(c.title));
  if (!story) return { text: persona, picked: 'whole persona (no story headings)' };

  const episodes = parts.filter((c) => c.level === 2 && c.top === story.title && /^episode \d+/i.test(c.title));
  const numbers = episodes.map((c) => Number(c.title.match(/\d+/)[0]));
  const people = parts.find((c) => c.level === 2 && /people in your life/i.test(c.title));
  const named = namesIn(people).filter((n) => mentions(talk, n));
  const asked = open === false ? [] : episodesNamed(talk, numbers);
  const storyTalk = open !== false && STORY_TALK.test(talk);
  const world = open !== false && (storyTalk || asked.length > 0 || named.length > 0 || WORLD_TALK.test(talk));
  const fullEpisodes = asked.length ? new Set(asked) : storyTalk ? new Set(numbers) : new Set();

  const out = [];
  for (const c of parts) {
    if (c.level === 1 && /with chris|talking to chris/i.test(c.title) && !owner) continue;
    if (c.level === 1 && /everyone else|visitor/i.test(c.title) && owner) continue;
    if (c.top && /with chris|talking to chris/i.test(c.top) && c.level === 2 && !owner) continue;
    if (c.top && /everyone else|visitor/i.test(c.top) && c.level === 2 && owner) continue;
    if (c === people && !world) continue; // nobody asked about her world: no cast list to reach for
    if (c.level === 1 && /your story in short/i.test(c.title) && !world) continue;
    if (c === people && !named.length && !storyTalk && !asked.length) { out.push(...shortPeople(c.lines)); continue; }
    if (episodes.includes(c)) {
      if (fullEpisodes.has(Number(c.title.match(/\d+/)[0]))) out.push(...c.lines);
      continue;
    }
    if (c === story && !fullEpisodes.size) continue; // her story's heading, with nothing under it this turn
    out.push(...c.lines);
  }
  if (!world) return { text: (unworld(out.join('\n')) + '\n\n' + NORMAL).replace(/\n{3,}/g, '\n\n').trim(), picked: `${owner ? 'Chris mode' : 'visitor mode'}, no story world` };
  if (!quiet) out.push('', STICK);
  const picked = [
    owner ? 'Chris mode' : 'visitor mode',
    fullEpisodes.size ? `episodes ${[...fullEpisodes].sort((a, b) => a - b).join(',')}` : world ? 'story in short' : 'no story',
    !world ? 'no story world' : named.length || storyTalk || asked.length ? 'people in full' : 'people short',
  ].join(', ');
  return { text: out.join('\n').replace(/\n{3,}/g, '\n\n').trim(), picked };
}
