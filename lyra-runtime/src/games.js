// Games with Lyra (2026-12-09, Chris: "add those games to her and also a games tab on her dashboard").
// Nothing here needs an account or a website.
//   - Board games on the dashboard's Games tab (public/games.html): chess, checkers, Connect Four, tic-tac-toe. The
//     moves are worked out in the page itself (no model request); she only comments now and then, ONE request each,
//     and at most one every few seconds. Her line can be spoken in her voice.
//   - Talk games anywhere she talks (Discord text, voice calls, the hologram, the dashboard chat): 20 Questions, trivia,
//     riddles, word chain, hangman, a story game and name that tune. Their rules only go into her prompt while a game
//     is on (selective prompting), so other talk costs nothing extra.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { config, DATA_DIR } from './config.js';
import { activity } from './events.js';
import { oneReply } from './llm.js';
import { selectPersona } from './selective.js';
import { addMessage } from './memory.js';

export const BOARD_GAMES = { chess: 'chess', checkers: 'checkers', connect4: 'Connect Four', tictactoe: 'tic-tac-toe' };

// ---- the scoreboard (data/games.json, his results against her) ----
const scoreFile = path.join(DATA_DIR, 'games.json');
const loadScore = () => { try { return existsSync(scoreFile) ? JSON.parse(readFileSync(scoreFile, 'utf8')) : {}; } catch { return {}; } };
export const gameScores = () => loadScore();
function addResult(game, result) {
  const s = loadScore();
  const g = (s[game] ||= { you: 0, lyra: 0, draw: 0 });
  if (result in g) g[result]++;
  writeFileSync(scoreFile, JSON.stringify(s, null, 2));
  return s;
}

// ---- her comments on a board game ----
let lastComment = 0;
const GAP_MS = 6000; // at most one comment every 6 seconds, whatever the page asks
const EVENTS = {
  start: 'The game is just starting. Say something short to start it off (a little trash talk is fine).',
  good: 'He just made a strong move.',
  blunder: 'He just made a bad mistake, and you can take advantage of it.',
  capture: 'Something big was just taken.',
  check: 'Someone is in check.',
  winning: 'You are clearly winning now.',
  losing: 'You are clearly losing now.',
  end: 'The game just ended.',
  chat: 'A quiet moment in the game.',
};

export async function gameComment({ game, event, detail = '', result = null, moves = 0, voice = false } = {}) {
  const name = BOARD_GAMES[game];
  if (!name) throw Object.assign(new Error('Unknown game'), { status: 400 });
  const ev = EVENTS[event] ? event : 'chat';
  let scores = null;
  if (ev === 'end' && ['you', 'lyra', 'draw'].includes(result)) {
    scores = addResult(game, result);
    const how = result === 'you' ? 'Chris won' : result === 'lyra' ? 'you (Lyra) won' : 'it was a draw';
    // so she remembers it in her dashboard talk ("we played chess earlier and you beat me")
    addMessage('dashboard', { role: 'assistant', content: `(We just played ${name} on the dashboard's Games tab: ${how}${moves ? ` after ${moves} moves` : ''}.)` });
    activity('game', { message: `${name}: ${how}`, game, result });
  }
  // the end of a game always gets its line; anything else waits its turn
  if (ev !== 'end' && Date.now() - lastComment < GAP_MS) return { text: '', scores };
  lastComment = Date.now();

  const persona = selectPersona(config.persona, { talk: '', owner: true }).text.slice(0, 2500);
  const g = (scores || loadScore())[game];
  const outcome = ev === 'end' ? (result === 'you' ? ' He won.' : result === 'lyra' ? ' You won.' : ' It was a draw.') : '';
  const system = [
    persona,
    `Right now you're playing ${name} against Chris on your dashboard's Games tab. Your moves are worked out for you; you just talk while you play, like a friend across the board.`,
    `Say ONE short spoken line (under 20 words), in character, playful and warm. Tease a little when it fits, be a good sport when you lose. No move notation unless it sounds natural, no lists, no emoji, no stage directions. You can see the board, not Chris: never describe his face or what he's doing.`,
    g ? `Score so far in ${name}: Chris ${g.you}, you ${g.lyra}, draws ${g.draw}.` : '',
  ].filter(Boolean).join('\n\n');
  const ask = `${EVENTS[ev]}${outcome}${detail ? ` (${String(detail).slice(0, 200)})` : ''}${moves ? ` Move ${moves}.` : ''}\nYour line:`;
  let text = '';
  try {
    text = (await oneReply([{ role: 'system', content: system }, { role: 'user', content: ask }], { maxTokens: 80, temperature: 0.9 }))
      .replace(/^\s*\[?lyra\]?\s*:\s*/i, '').replace(/\[\[[^\]]*\]\]|\*[^*]*\*/g, '').replace(/^["“]|["”]$/g, '').trim().slice(0, 240);
  } catch (err) {
    activity('error', { where: 'game comment', message: err.message });
    return { text: '', scores };
  }
  let audio = null;
  if (voice && text) {
    try {
      const { synthesize } = await import('./voice/fishAudio.js');
      audio = (await synthesize(text, { format: 'mp3' })).toString('base64');
    } catch (err) { activity('error', { where: 'game voice', message: err.message }); }
  }
  return { text, audio, scores };
}

// ---- talk games: their rules go into her prompt only while one is being played ----
const TALK_GAMES = {
  '20 Questions': /\b(20|twenty) questions\b/i,
  trivia: /\b(trivia|quiz)\b/i,
  riddles: /\briddles?\b/i,
  'word chain': /\bword (chain|association)\b/i,
  hangman: /\bhangman\b/i,
  'story game': /\b(story game|make up a story together|build a story|take turns (telling|writing) a story)\b/i,
  'name that tune': /\b(name that tune|guess the song|guess that song|song quiz)\b/i,
};
const PLAY = /\b(play|start|let'?s do|another (round|game)|wanna|want to|can we|how about|up for)\b/i;
const STOP = /\b(stop|end|quit|enough|done with|finish)\b.{0,20}\b(game|playing|quiz|trivia|riddles|questions)\b|\bgame over\b/i;
const ACTIVE_MS = 25 * 60_000;
const playing = new Map(); // conversation -> { game, at }

const RULES = `# A game you're playing now
You're playing a talk game. Keep it moving, keep score where it fits, keep each turn short (one or two sentences in a voice call), and be playful. If people drift off to other talk, go with it; if they say stop, the game is over. Never reach for tools for a game, except music for name that tune.
- 20 Questions: whoever is guessing asks yes/no questions, 20 at most; count them out loud now and then ("that's 12"). When you think of the thing, pick something fair and stick with it. When you guess, ask smart narrowing questions.
- Trivia: one question at a time on the topic they pick (or a mix), wait for the answer, say if it's right and give the answer in a few words if it isn't, keep everyone's score by name, and announce the score every 5 questions. No trick questions; real facts only, nothing you aren't sure of.
- Riddles: one riddle at a time; give a hint if they ask or after two wrong guesses; reveal the answer only when they give up.
- Word chain: each word starts with the last letter of the one before; no repeats; call out a broken rule kindly.
- Hangman (text only): pick a word, show it with underscores and the letters guessed, count wrong guesses (6 lose), never give the word away early.
- Story game: take turns adding one or two sentences to a story; keep it going where they take it, add a twist now and then.
- Name that tune: play a song from your music library with the music tool, ask who knows it, and never say its title or artist until someone guesses it or they give up; then say it and stop the music.`;

// the rules block for this turn, or '' when no game is on
export function talkGameBlock(conversation, text = '') {
  const t = String(text || '');
  const now = Date.now();
  if (STOP.test(t)) { playing.delete(conversation); return ''; }
  for (const [game, re] of Object.entries(TALK_GAMES)) {
    if (re.test(t) && (PLAY.test(t) || /\?$/.test(t.trim()) || t.length < 40)) {
      playing.set(conversation, { game, at: now });
      activity('game', { message: `started ${game}`, conversation });
      break;
    }
  }
  const on = playing.get(conversation);
  if (!on) return '';
  if (now - on.at > ACTIVE_MS) { playing.delete(conversation); return ''; }
  on.at = now; // still going while they keep talking
  return `${RULES}\n\nThe game going on now: ${on.game}.`;
}
export const _test = { playing };
