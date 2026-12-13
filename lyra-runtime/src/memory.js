import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { DATA_DIR, config } from './config.js';
import { embed } from './llm.js';

const db = new DatabaseSync(path.join(DATA_DIR, 'companion.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    conversation TEXT NOT NULL,
    role TEXT NOT NULL,
    user_id TEXT,
    name TEXT,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS messages_conv ON messages (conversation, id);
  CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY,
    user_id TEXT NOT NULL,
    content TEXT NOT NULL,
    embedding TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS memories_user ON memories (user_id);
  -- Consolidated history. Level 1: a paragraph covering one block of messages (up to last_message_id).
  -- Level 2: the running major summary that absorbs level-1 paragraphs (rolled_up = 1 once absorbed).
  CREATE TABLE IF NOT EXISTS summaries (
    id INTEGER PRIMARY KEY,
    conversation TEXT NOT NULL,
    level INTEGER NOT NULL,
    content TEXT NOT NULL,
    last_message_id INTEGER,
    rolled_up INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS summaries_conv ON summaries (conversation, level, id);
  -- Everyone the bot has talked to, with their tier (stranger | guest | friend). last_dm_at is set
  -- once they've DM'd it, which is what lets it DM them back.
  CREATE TABLE IF NOT EXISTS contacts (
    user_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    username TEXT,
    tier TEXT NOT NULL DEFAULT 'stranger',
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    last_dm_at INTEGER
  );
  -- People she has introduced herself to in voice, so each person only gets the "I'm an AI, I'm
  -- listening" hello once.
  CREATE TABLE IF NOT EXISTS greeted (
    user_id TEXT PRIMARY KEY,
    at INTEGER NOT NULL
  );
  -- Obligations: things she has committed to do, open until checked off. A target means "when this
  -- person shows up" (target_id once known, else matched by target_name); none means a standing priority.
  CREATE TABLE IF NOT EXISTS obligations (
    id INTEGER PRIMARY KEY,
    task TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'task',
    target_id TEXT,
    target_name TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    done_at INTEGER,
    note TEXT
  );
  CREATE TABLE IF NOT EXISTS persona_history (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    persona TEXT NOT NULL,
    reason TEXT,
    changed_by TEXT,
    created_at INTEGER NOT NULL
  );
`);

// What tools a reply used ("guide files: ok"), so later turns know it was already done.
try {
  db.exec('ALTER TABLE messages ADD COLUMN tools TEXT');
} catch {} // already there

// Emotional memory (Chris, 2026-11-20): a memory also keeps how the person seemed when they said it, and when
// ("Thursday night, by voice"), so she can bring it back with the feeling, not just the fact.
for (const col of ['feeling TEXT', 'moment TEXT', "kind TEXT DEFAULT 'fact'"]) {
  try { db.exec(`ALTER TABLE memories ADD COLUMN ${col}`); } catch {} // already there
}

const q = {
  addMessage: db.prepare(
    'INSERT INTO messages (conversation, role, user_id, name, content, created_at, tools) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ),
  recent: db.prepare(
    'SELECT role, user_id, name, content FROM messages WHERE conversation = ? ORDER BY id DESC LIMIT ?',
  ),
  clearConversation: db.prepare('DELETE FROM messages WHERE conversation = ?'),
  clearSummaries: db.prepare('DELETE FROM summaries WHERE conversation = ?'),
  summarizedUpTo: db.prepare(
    'SELECT COALESCE(MAX(last_message_id), 0) AS id FROM summaries WHERE conversation = ? AND level = 1',
  ),
  messagesAfter: db.prepare(
    'SELECT id, role, user_id, name, content, created_at FROM messages WHERE conversation = ? AND id > ? ORDER BY id LIMIT ?',
  ),
  countAfter: db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation = ? AND id > ?'),
  recentWithIds: db.prepare(
    'SELECT id, role, user_id, name, content, tools, created_at FROM messages WHERE conversation = ? ORDER BY id DESC LIMIT ?',
  ),
  addSummary: db.prepare(
    'INSERT INTO summaries (conversation, level, content, last_message_id, created_at) VALUES (?, ?, ?, ?, ?)',
  ),
  openParagraphs: db.prepare(
    'SELECT id, content, created_at FROM summaries WHERE conversation = ? AND level = 1 AND rolled_up = 0 ORDER BY id',
  ),
  majorSummary: db.prepare(
    'SELECT id, content, created_at FROM summaries WHERE conversation = ? AND level = 2 ORDER BY id DESC LIMIT 1',
  ),
  markRolledUp: db.prepare('UPDATE summaries SET rolled_up = 1 WHERE conversation = ? AND level = 1 AND id <= ?'),
  allSummaries: db.prepare('SELECT * FROM summaries WHERE conversation = ? ORDER BY id DESC'),
  addMemory: db.prepare('INSERT INTO memories (user_id, content, embedding, created_at) VALUES (?, ?, ?, ?)'),
  addMemoryFelt: db.prepare('INSERT INTO memories (user_id, content, embedding, created_at, feeling, moment, kind) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  userMemories: db.prepare('SELECT id, content, embedding, feeling, moment, kind, created_at FROM memories WHERE user_id = ?'),
  listMemories: db.prepare('SELECT id, content, created_at, feeling, moment, kind FROM memories WHERE user_id = ? ORDER BY id'),
  deleteMemory: db.prepare('DELETE FROM memories WHERE id = ? AND user_id = ?'),
  deleteAllMemories: db.prepare('DELETE FROM memories WHERE user_id = ?'),
  memoryUsers: db.prepare(
    `SELECT m.user_id, COUNT(*) AS count, MAX(m.created_at) AS last,
       (SELECT name FROM messages WHERE user_id = m.user_id AND name IS NOT NULL ORDER BY id DESC LIMIT 1) AS name
     FROM memories m GROUP BY m.user_id ORDER BY last DESC`,
  ),
  conversations: db.prepare(
    'SELECT conversation, COUNT(*) AS count, MAX(created_at) AS last FROM messages GROUP BY conversation ORDER BY last DESC',
  ),
  stats: db.prepare('SELECT (SELECT COUNT(*) FROM messages) AS messages, (SELECT COUNT(*) FROM memories) AS memories'),
  upsertContact: db.prepare(
    `INSERT INTO contacts (user_id, name, username, first_seen, last_seen, last_dm_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET name = excluded.name, username = COALESCE(excluded.username, username),
       last_seen = excluded.last_seen, last_dm_at = COALESCE(excluded.last_dm_at, last_dm_at)`,
  ),
  contacts: db.prepare('SELECT user_id, name, username, tier, last_seen, last_dm_at FROM contacts ORDER BY last_seen DESC'),
  contactTier: db.prepare('SELECT tier FROM contacts WHERE user_id = ?'),
  setContactTier: db.prepare('UPDATE contacts SET tier = ? WHERE user_id = ?'),
  addPersona: db.prepare(
    'INSERT INTO persona_history (name, persona, reason, changed_by, created_at) VALUES (?, ?, ?, ?, ?)',
  ),
  personaHistory: db.prepare('SELECT * FROM persona_history ORDER BY id DESC LIMIT ?'),
  personaVersion: db.prepare('SELECT * FROM persona_history WHERE id = ?'),
  personaCount: db.prepare('SELECT COUNT(*) AS n FROM persona_history'),
};

// ---- Persona versions (every change is kept so it can be rolled back) ----

export function savePersonaVersion({ name, persona, reason = null, changedBy = null }) {
  q.addPersona.run(name, persona, reason, changedBy, Date.now());
}

export function personaHistory(limit = 50) {
  return q.personaHistory.all(limit);
}

export function personaVersion(id) {
  return q.personaVersion.get(id);
}

export function hasPersonaHistory() {
  return q.personaCount.get().n > 0;
}

// ---- Contacts ----

// Records that the bot heard from someone (and whether it was a DM). New people start as strangers.
export function noteContact({ userId, name, username = null, dm = false }) {
  const now = Date.now();
  q.upsertContact.run(userId, name, username, now, now, dm ? now : null);
}

export function contactTier(userId) {
  return q.contactTier.get(userId)?.tier ?? 'stranger';
}

export function setContactTier(userId, tier) {
  return q.setContactTier.run(tier, userId).changes > 0;
}

export function listContacts() {
  return q.contacts.all();
}

// Finds a contact by ID, display name or username (exact match first, then partial).
// dmOnly limits it to people who have DM'd the bot.
export function findContact(who, { dmOnly = false } = {}) {
  const needle = String(who).trim().replace(/^@/, '').toLowerCase();
  if (!needle) return null;
  const all = q.contacts.all().filter((c) => !dmOnly || c.last_dm_at);
  const names = (c) => [c.user_id, c.name, c.username].filter(Boolean).map((n) => n.toLowerCase());
  return (
    all.find((c) => names(c).includes(needle)) ??
    all.find((c) => names(c).some((n) => n.includes(needle))) ??
    null
  );
}

// ---- Short-term: rolling conversation history (per channel, or per voice session) ----

export function addMessage(conversation, { role, userId = null, name = null, content, tools = null }) {
  q.addMessage.run(conversation, role, userId, name, content, Date.now(), tools);
}

export function recentMessages(conversation, limit = config.historyLimit) {
  return q.recent.all(conversation, limit).reverse();
}

export function clearConversation(conversation) {
  q.clearConversation.run(conversation);
  q.clearSummaries.run(conversation);
}

// ---- Consolidation: old messages are boiled down into paragraphs, and paragraphs into a major summary ----

// What the model sees as raw history: everything not yet summarized, plus the last few
// messages before that so a fresh summary doesn't leave it mid-sentence.
export function promptMessages(conversation, overlap = 10, limit = config.historyLimit) {
  const cutoff = q.summarizedUpTo.get(conversation).id;
  const rows = q.recentWithIds.all(conversation, limit).reverse();
  return rows.filter((m, i) => m.id > cutoff || i >= rows.length - overlap);
}

// The oldest block of `size` messages that hasn't been summarized yet, or null if there isn't a full one.
export function unsummarizedBlock(conversation, size) {
  const cutoff = q.summarizedUpTo.get(conversation).id;
  if (q.countAfter.get(conversation, cutoff).n < size) return null;
  return q.messagesAfter.all(conversation, cutoff, size);
}

export function addSummary(conversation, { level, content, lastMessageId = null }) {
  q.addSummary.run(conversation, level, content, lastMessageId, Date.now());
}

// Paragraphs written since the last major summary.
export function openParagraphs(conversation) {
  return q.openParagraphs.all(conversation);
}

export function majorSummary(conversation) {
  return q.majorSummary.get(conversation) ?? null;
}

// Saves a new major summary and marks the paragraphs it absorbed (up to id) as done.
export function rollUp(conversation, content, upToParagraphId) {
  db.exec('BEGIN');
  try {
    addSummary(conversation, { level: 2, content });
    q.markRolledUp.run(conversation, upToParagraphId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function summaries(conversation) {
  return q.allSummaries.all(conversation);
}

// ---- Long-term: facts about each user, retrieved by semantic similarity ----

// How someone was at one moment, not a lasting fact (2026-11-29): "Chris has been up since 2 AM", saved on a
// Wednesday night, came back for days, and she kept telling him to sleep on a Sunday afternoon. Worse, her own
// "you've been up since 2 AM" got saved again as "Chris has been awake since 2 AM and it is now 5:41 PM".
// The memory prompt already says to skip these; the model saves them anyway, so code keeps them out.
const MOMENTARY = new RegExp(
  '\\b(up since|awake since|been (up|awake) (for|all)|(it is|it\'s) now (almost |about |around )?\\d|just past (one|two|three|four|five|six|\\d)|' +
    '(is|was|seemed|seems|looks?|looked|feels?|felt|sounds?|sounded) (very |really |so |a bit )?(tired|exhausted|sleepy|drowsy)|hasn\'?t slept|' +
    '(get|getting) some (sleep|rest)|go to (bed|sleep)|drink (some )?water|told (him |chris )?to (sleep|rest)|reminded .{0,40}\\b(sleep|rest|water)\\b|' +
    'at (almost |about |around )?(\\d{1,2}|one|two|three|four|five)( ?(a\\.?m\\.?|in the morning)))',
  'i',
);
export const isMomentary = (text) => MOMENTARY.test(String(text || ''));
const MOMENT_KEEP = 12 * 3600e3; // from today: still useful ("he just got home from a long shift")

// Memories that only log a chat ("Chris asked Lyra if she is a bot", "Chris shared a warm goodnight") rather than say
// something about the person. They matched almost any message and crowded out real facts (2026-12-13: a turn about
// his work got three goodnights), so they count a little less and at most two come back at once.
const CHAT_LOG = /^\S+ (asked|said|told|shared|mentioned|called|responded|replied|thanked|greeted|wished)\b/i;

export async function recall(userId, query) {
  const rows = q.userMemories.all(userId).filter((r) => !isMomentary(r.content) || Date.now() - (r.created_at || 0) < MOMENT_KEEP);
  if (!rows.length) return [];
  let qv;
  try {
    [qv] = await embed([query], { inputType: 'query' });
  } catch {
    return []; // embedder down
  }
  return rows
    .map((r) => ({ id: r.id, content: r.content, feeling: r.feeling || null, moment: r.moment || null, kind: r.kind || 'fact', at: r.created_at || null, score: cosine(qv, JSON.parse(r.embedding)) }))
    .map((r) => (CHAT_LOG.test(r.content) ? { ...r, score: r.score * 0.9 } : r))
    .filter((r) => r.score >= config.memory.minScore)
    .sort((a, b) => b.score - a.score)
    .filter((r, i, all) => !CHAT_LOG.test(r.content) || all.slice(0, i).filter((x) => CHAT_LOG.test(x.content)).length < 2)
    .slice(0, config.memory.topK);
}

// Stores facts, skipping any that are near-duplicates of what we already know. A fact is a string, or
// { text, feeling, moment, kind } to keep how the person seemed and when (kind: 'fact' or 'moment').
// A near-duplicate that now comes with a feeling the old one lacked gets the feeling added.
export async function remember(userId, items) {
  if (!items.length) return [];
  const list = items.map((f) => (typeof f === 'string' ? { text: f } : f)).filter((f) => !isMomentary(f.text));
  if (!list.length) return [];
  const facts = list.map((f) => f.text);
  let vectors;
  try {
    vectors = await embed(facts, { inputType: 'passage' });
  } catch {
    return []; // embedder down
  }
  const rows = q.userMemories.all(userId).map((r) => ({ ...r, v: JSON.parse(r.embedding) }));
  const saved = [];
  list.forEach((f, i) => {
    const v = vectors[i];
    const twin = rows.find((r) => cosine(v, r.v) >= config.memory.dedupeScore);
    if (twin) {
      if (f.feeling && !twin.feeling) db.prepare('UPDATE memories SET feeling = ?, moment = ? WHERE id = ?').run(f.feeling, f.moment ?? null, twin.id);
      return;
    }
    q.addMemoryFelt.run(userId, f.text, JSON.stringify(v), Date.now(), f.feeling || null, f.moment || null, f.kind || 'fact');
    rows.push({ v, feeling: f.feeling });
    saved.push(f.feeling ? `${f.text} (${f.feeling})` : f.text);
  });
  return saved;
}

export function listMemories(userId) {
  return q.listMemories.all(userId);
}

// every memory with its fingerprint, for the memory gardener (gardener.js)
export function allMemoriesWithVectors() {
  return db.prepare('SELECT m.id, m.user_id, m.content, m.created_at, m.embedding, c.name FROM memories m LEFT JOIN contacts c ON c.user_id = m.user_id ORDER BY m.id').all()
    .map((r) => ({ ...r, v: (() => { try { return JSON.parse(r.embedding); } catch { return null; } })(), embedding: undefined }));
}

export function forget(userId, id) {
  return id == null ? q.deleteAllMemories.run(userId).changes : q.deleteMemory.run(id, userId).changes;
}

// ---- Dashboard queries ----

export function memoryUsers() {
  return q.memoryUsers.all();
}

export function conversations() {
  return q.conversations.all();
}

export function stats() {
  return q.stats.get();
}

// People she already knew before greetings existed don't need the introduction.
if (!db.prepare('SELECT 1 FROM greeted LIMIT 1').get()) {
  db.exec('INSERT OR IGNORE INTO greeted (user_id, at) SELECT user_id, first_seen FROM contacts');
}

// Marks someone as greeted; returns false if they already were (so callers greet only once).
export function markGreeted(userId) {
  return db.prepare('INSERT OR IGNORE INTO greeted (user_id, at) VALUES (?, ?)').run(userId, Date.now()).changes > 0;
}

// ---- Check-in consent (their profile card) ----
// Whether she may reach out to someone on her own: asked once, in person; their answer, how often,
// and what they'd like to talk about. "no" is permanent: she never asks again.
for (const [col, type] of [['reach_out', 'TEXT'], ['reach_every_days', 'INTEGER'], ['reach_note', 'TEXT'], ['reach_asked_at', 'INTEGER'], ['reached_at', 'INTEGER']]) {
  try {
    db.exec(`ALTER TABLE contacts ADD COLUMN ${col} ${type}`);
  } catch {} // already there
}

export function reachCard(userId) {
  return db.prepare('SELECT user_id, name, tier, reach_out, reach_every_days, reach_note, reach_asked_at, reached_at FROM contacts WHERE user_id = ?').get(userId) ?? null;
}

export function setReach(userId, { answer, everyDays, note }) {
  const card = reachCard(userId);
  if (!card) return false;
  if (card.reach_out === 'no' && answer === 'yes') return false; // a no is final
  db.prepare('UPDATE contacts SET reach_out = ?, reach_every_days = ?, reach_note = ? WHERE user_id = ?').run(
    answer,
    answer === 'yes' ? Math.max(1, Math.round(everyDays || 7)) : null,
    note ?? card.reach_note,
    userId,
  );
  return true;
}

export const markAskedReach = (userId) => db.prepare('UPDATE contacts SET reach_asked_at = ? WHERE user_id = ?').run(Date.now(), userId);
export const markReached = (userId) => db.prepare('UPDATE contacts SET reached_at = ? WHERE user_id = ?').run(Date.now(), userId);

// Someone known under another name: "ILGAV3NG3R's real name is Brandon" in their memories means
// "Brandon" is ILGAV3NG3R. Returns their user id, or null.
export function personByRealName(name) {
  const n = String(name ?? '').trim();
  if (n.length < 2) return null;
  const row = db
    .prepare(`SELECT user_id FROM memories WHERE content LIKE ? OR content LIKE ? OR content LIKE ? OR content LIKE ? ORDER BY id DESC LIMIT 1`)
    .get(`%real name is ${n}%`, `%goes by ${n}%`, `%also called ${n}%`, `%nickname is ${n}%`);
  return row?.user_id ?? null;
}

// ---- Obligations ----

export function addObligation({ task, kind = 'task', targetId = null, targetName = null, createdBy = null }) {
  return Number(
    db.prepare('INSERT INTO obligations (task, kind, target_id, target_name, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(task, kind, targetId, targetName, createdBy, Date.now()).lastInsertRowid,
  );
}

export function openObligations() {
  return db.prepare('SELECT * FROM obligations WHERE done_at IS NULL ORDER BY id').all();
}

// Open items waiting for this person: by id, or by a name given before she'd met them
// ("when UltraLogic joins..."), matched against their display name or username.
export function obligationsFor(userId, names = []) {
  const lower = names.filter(Boolean).map((n) => n.toLowerCase());
  return openObligations().filter((o) => {
    if (o.target_id) return o.target_id === userId;
    if (!o.target_name) return false;
    const want = o.target_name.toLowerCase();
    return lower.some((n) => n === want || n.includes(want) || want.includes(n));
  });
}

export function completeObligation(id, note = null, userId = null) {
  return db.prepare('UPDATE obligations SET done_at = ?, note = ?, target_id = COALESCE(target_id, ?) WHERE id = ? AND done_at IS NULL')
    .run(Date.now(), note, userId, id).changes > 0;
}

export function cancelObligation(id) {
  return db.prepare("UPDATE obligations SET done_at = ?, note = 'cancelled' WHERE id = ? AND done_at IS NULL").run(Date.now(), id).changes > 0;
}

// A conversation's whole history in order, a page at a time (for rebuilding memories).
export function messagesPage(conversation, afterId = 0, size = 40) {
  return q.messagesAfter.all(conversation, afterId, size);
}

export function forgetEveryone() {
  return db.prepare('DELETE FROM memories').run().changes;
}

// New fingerprints for every memory, with the current embedding model (2026-11-25: the old model was retired, and
// fingerprints from two different models can't be compared). The memories themselves don't change.
export async function reembedMemories({ batch = 16, onProgress } = {}) {
  const rows = db.prepare('SELECT id, content FROM memories').all();
  const set = db.prepare('UPDATE memories SET embedding = ? WHERE id = ?');
  let done = 0;
  for (let i = 0; i < rows.length; i += batch) {
    const part = rows.slice(i, i + batch);
    const vectors = await embed(part.map((r) => r.content), { inputType: 'passage' });
    part.forEach((r, j) => set.run(JSON.stringify(vectors[j]), r.id));
    done += part.length;
    onProgress?.(done, rows.length);
  }
  return done;
}

export async function addMemoryManually(userId, content) {
  const [v] = await embed([content], { inputType: 'passage' });
  q.addMemory.run(userId, content, JSON.stringify(v), Date.now());
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

// Someone's own messages since a time, oldest first: when, where and what (rhythms.js counts these, no model)
export function messagesBy(userIds, since = 0) {
  const ids = [].concat(userIds).filter(Boolean);
  if (!ids.length) return [];
  return db.prepare(`SELECT conversation, content, created_at FROM messages WHERE role = 'user' AND created_at >= ? AND user_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`).all(since, ...ids);
}

// Every line, in order, of the conversations someone took part in since a time (reactions.js pairs her replies
// with what they said next; no model)
export function conversationsOf(userIds, since = 0) {
  const ids = [].concat(userIds).filter(Boolean);
  if (!ids.length) return [];
  const marks = ids.map(() => '?').join(',');
  return db.prepare(`SELECT conversation, role, user_id, name, content, created_at FROM messages WHERE created_at >= ? AND conversation IN (SELECT DISTINCT conversation FROM messages WHERE user_id IN (${marks}) AND created_at >= ?) ORDER BY conversation, id`).all(since, ...ids, since);
}

// One name per person in their memories (2026-12-13). Facts are written with the name someone had when they said
// them, so a person who changed their display name has memories under two names, and next to a cast character with
// a similar name she mixed them up. At startup, each person's older names (the ones their own messages were sent
// under) are swapped for their current one in their memories, and the changed memories get new fingerprints so
// recall still finds them. Her memory is copied to data/backups first. Nothing to do once they all match.
export async function unifyNames() {
  const changes = [];
  for (const c of db.prepare('SELECT user_id, name FROM contacts').all()) {
    if (!c.name || c.name.length < 2) continue;
    const old = db.prepare("SELECT DISTINCT name FROM messages WHERE user_id = ? AND role = 'user' AND name IS NOT NULL").all(c.user_id)
      .map((r) => r.name).filter((n) => n && n !== c.name && n.length >= 3 && !/\(bot\)/i.test(n));
    if (!old.length) continue;
    const re = new RegExp(`\\b(${old.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'g');
    for (const m of db.prepare('SELECT id, content FROM memories WHERE user_id = ?').all(c.user_id)) {
      const next = m.content.replace(re, c.name);
      if (next !== m.content) changes.push({ id: m.id, content: next });
    }
  }
  if (!changes.length) return 0;
  mkdirSync(path.join(DATA_DIR, 'backups'), { recursive: true });
  db.exec(`VACUUM INTO '${path.join(DATA_DIR, 'backups', `companion-before-names-${Date.now()}.db`).replace(/'/g, "''")}'`);
  let vectors = [];
  try { vectors = await embed(changes.map((c) => c.content), { inputType: 'passage' }); } catch { vectors = []; }
  const upd = db.prepare('UPDATE memories SET content = ?, embedding = COALESCE(?, embedding) WHERE id = ?');
  changes.forEach((c, i) => upd.run(c.content, vectors[i] ? JSON.stringify(vectors[i]) : null, c.id));
  return changes.length;
}

// How long she's been talking with people (her first message), for "you've existed for N weeks": without it she said
// things like "he told me months ago" when she was four weeks old (2026-12-13)
let firstAt = 0;
export function firstMessageAt() {
  if (!firstAt) firstAt = db.prepare('SELECT MIN(created_at) AS t FROM messages').get()?.t || Date.now();
  return firstAt;
}
