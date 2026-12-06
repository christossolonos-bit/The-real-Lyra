import { Ollama } from 'ollama';
import { config } from './config.js';

const ollama = new Ollama({ host: config.ollama.host });
const KEEP_ALIVE = '30m';

// Tool rounds per reply (TOOL_ROUNDS in .env): enough to look something up and then act on it. The
// planner already limits which tools are offered; file and code work get more (see companion.js).
const MAX_TOOL_ROUNDS = Math.max(1, Number(process.env.TOOL_ROUNDS) || 4);
// A tool result that failed or came back incomplete (see runTool's result header in tools.js).
const SETBACK = /^\[[\w-]+: error|^Error|TRUNCATED|NOT READ/;
const LOOKUP_FILLERS = ['Hang on, let me look that up.', 'One sec, checking.', 'Let me look into that real quick.'];

// Streams a chat reply, calling onSentence for each complete sentence as it arrives
// (so voice can start speaking before the whole reply is generated). Returns the full text.
// If tools are given, the model may call them; results are fed back and it keeps going.
// maxRounds: how many times the model may call tools before it must answer. repeatable: tools it
// may call more than once (working on files takes read, edit, read again); every other tool runs
// at most once per reply.
// free: bookkeeping tools (her notes); a round that only uses those doesn't count against
// maxRounds, up to two such rounds, so taking a note never costs her the reply.
// mustCall: a tool the first round has to call (a lookup where answering from memory would be wrong, 2026-11-21).
export async function chat(messages, { onSentence, tools = [], runTool, maxRounds = MAX_TOOL_ROUNDS, repeatable = [], free = [], voice = false, mustCall = null } = {}) {
  messages = [...messages];
  let full = '';
  let spoke = false;
  const used = new Set();
  let paid = 0, freeRounds = 0, nudged = false, retried = false;
  const outcomes = []; // "files read: ok", for the notice when rounds run out
  const say = async (sentence) => {
    spoke = true;
    await onSentence(sentence);
  };

  for (let round = 0; ; round++) {
    const offerTools = tools.length > 0 && paid < maxRounds;
    const force = round === 0 && offerTools && mustCall && tools.some((t) => t.function.name === mustCall) ? mustCall : null;
    // real tools in hand (a reminder, money, the diary…), not only her note-keeping: the big model gets longer to
    // answer before a fallback writes it (2026-11-25: the fallback set "at 8pm" as "in 8 hours")
    const important = offerTools && tools.some((t) => !free.includes(t.function.name) && !LIGHT_TOOLS.has(t.function.name));
    const stream = await startChat(messages, offerTools ? tools : null, voice, force, important);

    let content = '';
    let pending = '';
    let calls = [];
    for await (const part of stream) {
      if (part.message?.tool_calls?.length) calls.push(...part.message.tool_calls);
      const chunk = part.message?.content ?? '';
      content += chunk;
      if (!onSentence) continue;
      pending += chunk;
      let cut;
      while ((cut = findSentenceEnd(pending)) !== -1) {
        const sentence = pending.slice(0, cut).trim();
        pending = pending.slice(cut);
        if (sentence) await say(sentence);
      }
    }
    if (onSentence && pending.trim()) await say(pending.trim());
    if (content.trim()) full += (full ? ' ' : '') + content.trim();
    // Each tool at most once per reply (unless repeatable), even if the model asks for it again.
    calls = calls.filter((c) => repeatable.includes(c.function.name) || (!used.has(c.function.name) && used.add(c.function.name)));
    if (!calls.length) {
      // Tools ran but nothing was said: ask once more, without tools, for the actual reply.
      if (!full.trim() && round > 0 && !nudged) {
        nudged = true;
        paid = maxRounds;
        messages.push({ role: 'user', content: '(Now reply to them. Say your answer out loud; no tools.)' });
        continue;
      }
      return full;
    }
    if (calls.every((c) => free.includes(c.function.name)) && freeRounds < 2) freeRounds++;
    else paid++;

    // Avoid dead air in voice while a tool runs.
    if (onSentence && !spoke && calls.some((c) => c.function.name === 'web_search')) await say(LOOKUP_FILLERS[Math.floor(Math.random() * LOOKUP_FILLERS.length)]);
    messages.push({ role: 'assistant', content, tool_calls: calls });
    let setback = false;
    for (const call of calls) {
      const result = await runTool(call.function.name, call.function.arguments);
      const bad = SETBACK.test(result);
      if (bad) {
        setback = true;
        used.delete(call.function.name); // a call that failed didn't happen, so it may be made again
      }
      if (!free.includes(call.function.name)) {
        let action = '';
        try { action = JSON.parse(call.function.arguments || '{}').action ?? ''; } catch {}
        outcomes.push(`${call.function.name}${action ? ` ${action}` : ''}: ${bad ? (/TRUNCATED|NOT READ/.test(result) ? 'incomplete' : 'failed') : 'ok'}`);
      }
      messages.push({ role: 'tool', content: result, tool_name: call.function.name, tool_call_id: call.id });
    }
    // An error or a cut-short read gets one more round to fix the call or read on, even when the
    // turn's rounds are used up, instead of answering on half the facts. Once per reply.
    if (setback && paid >= maxRounds && !retried) {
      retried = true;
      paid = maxRounds - 1;
    }
    // Out of rounds: say so, with what was done, so the answer is honest about what isn't.
    if (paid >= maxRounds && tools.length) {
      messages.push({
        role: 'user',
        content: `(No more tool rounds this reply. Calls made: ${outcomes.join('; ') || 'none'}. Answer now; be clear about anything that failed or isn't finished, and that it can be continued next message.)`,
      });
    }
  }
}

// tools that are always in hand and harmless if a fallback uses them
const LIGHT_TOOLS = new Set(['guide', 'request_tool', 'thread', 'threads', 'note', 'scratchpad']);

async function startChat(messages, tools, voice = false, force = null, important = false) {
  if (config.brain === 'openrouter') return openRouterChat(messages, tools, voice, force);
  if (config.brain === 'nvidia') return nvidiaChat(messages, tools, force, important, voice);
  const request = {
    model: config.ollama.model,
    messages,
    stream: true,
    think: config.ollama.think,
    keep_alive: KEEP_ALIVE,
    options: { num_ctx: config.ollama.numCtx },
  };
  if (!tools) return ollama.chat(request);
  try {
    return await ollama.chat({ ...request, tools });
  } catch (err) {
    // Models without tool support: just answer without tools.
    if (/does not support tools/i.test(err.message)) return ollama.chat(request);
    throw err;
  }
}

// ---- NVIDIA NIM / OpenRouter: OpenAI-style chat completions (SSE) ----

const OPENROUTER = 'https://openrouter.ai/api/v1';
export const openRouterHeaders = () => ({
  Authorization: `Bearer ${config.openrouter.apiKey}`,
  'Content-Type': 'application/json',
  'HTTP-Referer': 'http://127.0.0.1', // shows up as the app in OpenRouter's activity log
  'X-Title': config.botName,
});

const nvidiaHeaders = () => ({
  Authorization: `Bearer ${config.nvidia.apiKey}`,
  'Content-Type': 'application/json',
  Accept: 'application/json',
});

// Shared SSE reader → Ollama-shaped chunks for chat().
async function* streamOpenAIChat(res, label) {
  const calls = [];
  const dec = new TextDecoder();
  let buf = '';
  for await (const bytes of res.body) {
    buf += dec.decode(bytes, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      const chunk = JSON.parse(data);
      if (chunk.error) throw new Error(`${label}: ${chunk.error.message ?? JSON.stringify(chunk.error)}`);
      const delta = chunk.choices?.[0]?.delta ?? {};
      for (const tc of delta.tool_calls ?? []) {
        const c = (calls[tc.index ?? 0] ??= { id: '', function: { name: '', arguments: '' } });
        if (tc.id) c.id = tc.id;
        if (tc.function?.name) c.function.name += tc.function.name;
        if (tc.function?.arguments) c.function.arguments += tc.function.arguments;
      }
      if (delta.content) yield { message: { content: delta.content } };
    }
  }
  if (calls.length) yield { message: { content: '', tool_calls: calls.filter(Boolean) } };
}

// NVIDIA NIM chat — Nemotron burns the token budget on reasoning unless enable_thinking is false.
// The big model writes her replies; if it hasn't started answering within firstWordMs (or fails), a fallback model
// writes this one instead (2026-11-25: the free API kept the big model 20-40 s per reply). lastChatModel says which.
// Every NVIDIA request is counted, so background jobs (the Core lab) can stay well inside the free limit of about
// 40 a minute and leave room for her replies (2026-11-25)
const nvidiaCalls = [];
function noteNvidiaCall() { const t = Date.now(); nvidiaCalls.push(t); while (nvidiaCalls.length && t - nvidiaCalls[0] > 60_000) nvidiaCalls.shift(); }
export const nvidiaCallsLastMinute = () => nvidiaCalls.filter((t) => Date.now() - t < 60_000).length;
export const bigModelSlow = () => Date.now() < bigSlowUntil;
export let lastChatModel = '';
// once the big model was too slow, it's skipped for slowPauseMs (no 8 s wait on every round), then tried again
let bigSlowUntil = 0;
async function* nvidiaChat(messages, tools, force = null, important = false, voice = false) {
  if (!config.nvidia.apiKey) throw new Error('NVIDIA is the teacher, but NVIDIA_API_KEY is empty in .env');
  const models = [config.nvidia.model, ...(config.nvidia.fallbackModels || [])].filter((m, i, a) => m && a.indexOf(m) === i);
  // with real tools in hand, the big model is always tried and gets toolWaitMs; plain chat skips it while it's slow
  const wait = important ? (config.nvidia.toolWaitMs || 25_000) : (config.nvidia.firstWordMs || 8000);
  for (let i = !important && Date.now() < bigSlowUntil && models.length > 1 ? 1 : 0; i < models.length; i++) {
    const last = i === models.length - 1;
    const ac = new AbortController();
    const timer = last ? null : setTimeout(() => ac.abort(), wait);
    let first;
    let it;
    try {
      const res = await nvidiaRequest(models[i], messages, tools, force, ac.signal, voice);
      it = streamOpenAIChat(res, 'NVIDIA')[Symbol.asyncIterator]();
      first = await it.next(); // the first words (or a tool call): the model is answering
    } catch (err) {
      if (timer) clearTimeout(timer);
      if (last) throw err;
      const why = ac.signal.aborted ? `no answer in ${Math.round(wait / 1000)} s` : err.message.slice(0, 120);
      if (i === 0) bigSlowUntil = Date.now() + (config.nvidia.slowPauseMs || 600_000);
      try { (await import('./events.js')).activity('brain', { message: `${models[i]}: ${why}; ${models[i + 1]} answers instead${i === 0 ? ` (and for the next ${Math.round((config.nvidia.slowPauseMs || 600_000) / 60_000)} min)` : ''}` }); } catch {}
      continue;
    }
    if (timer) clearTimeout(timer);
    if (i === 0) bigSlowUntil = 0;
    lastChatModel = models[i];
    if (!first.done) yield first.value;
    for (let r = await it.next(); !r.done; r = await it.next()) yield r.value;
    return;
  }
}
// a fallback model is smaller and makes things up more easily (2026-11-25: an invented "chicken and dumplings"
// evening went into his diary): stricter rules, and calmer sampling
const FALLBACK_RULES = 'Strict rules for this reply: only say things that are in this conversation, your memories above or a tool result. ' +
  'Never invent past events, plans, people or things anyone said; if you don\'t know, ask. Only use a tool when the latest message clearly asks for it. ' +
  'For a reminder at a clock time they named, pass that exact time as a date-time (like 2026-11-25T20:00), never "in N hours". ' +
  'Never repeat or quote their message and never start with a "[Name]:" label: just answer. Keep to the length asked for above (in a voice call: 1 to 3 short sentences).';
async function nvidiaRequest(model, messages, tools, force, signal, voice = false) {
  const fallback = model !== config.nvidia.model;
  let msgs = messages.map(toOpenAI);
  if (fallback) {
    const at = msgs.findIndex((m) => m.role !== 'system');
    msgs = [...msgs.slice(0, at < 0 ? msgs.length : at), { role: 'system', content: FALLBACK_RULES }, ...msgs.slice(at < 0 ? msgs.length : at)];
  }
  const body = {
    model,
    stream: true,
    // a fallback in a voice call can't ramble: about 3 sentences (2026-11-25: it spoke 10 for a hello)
    max_tokens: fallback && voice ? Math.min(config.nvidia.maxTokens || 256, 110) : config.nvidia.maxTokens,
    temperature: fallback ? 0.3 : 0.6,
    top_p: 0.95,
    messages: msgs,
    chat_template_kwargs: { enable_thinking: false },
  };
  if (tools) body.tools = tools;
  if (tools && force) body.tool_choice = { type: 'function', function: { name: force } };
  noteNvidiaCall();
  const res = await fetch(`${config.nvidia.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: nvidiaHeaders(),
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new Error(`NVIDIA (${model}) failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  return res;
}

// Yields the same shape as Ollama's stream ({ message: { content, tool_calls } }) so chat()
// handles both. Reasoning tokens are dropped: only the answer is spoken.
async function* openRouterChat(messages, tools, voice = false, force = null) {
  // Spoken replies use their own (default: no) reasoning: on Grok 4.20 medium reasoning alone added
  // about 10 seconds before the first word. Text and tool work keep the main setting.
  const effort = voice ? config.openrouter.voiceReasoning : config.openrouter.reasoning;
  if (!config.openrouter.apiKey) throw new Error('OpenRouter is the brain, but OPENROUTER_API_KEY is empty in .env');
  const body = {
    model: config.openrouter.model,
    stream: true,
    messages: messages.map(toOpenAI),
    ...(effort === 'none' ? { reasoning: { enabled: false } } : { reasoning: { effort, exclude: true } }),
  };
  if (tools) body.tools = tools;
  if (tools && force) body.tool_choice = { type: 'function', function: { name: force } };
  const res = await fetch(`${OPENROUTER}/chat/completions`, { method: 'POST', headers: openRouterHeaders(), body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`OpenRouter (${config.openrouter.model}) failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  yield* streamOpenAIChat(res, 'OpenRouter');
}

// Ollama-style history to OpenAI style: tool calls need ids and string arguments.
function toOpenAI(m) {
  if (m.role === 'tool') return { role: 'tool', tool_call_id: m.tool_call_id ?? m.tool_name, content: m.content };
  if (!m.tool_calls) return { role: m.role, content: m.content };
  return {
    role: 'assistant',
    content: m.content || null,
    tool_calls: m.tool_calls.map((c) => ({
      id: c.id ?? c.function.name,
      type: 'function',
      function: { name: c.function.name, arguments: typeof c.function.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function.arguments ?? {}) },
    })),
  };
}

// OpenRouter's catalogue, for the dashboard's model pickers.
export async function openRouterModels() {
  const res = await fetch(`${OPENROUTER}/models`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`OpenRouter model list failed (${res.status})`);
  const { data } = await res.json();
  return data.map((m) => ({
    id: m.id,
    name: m.name,
    reasoning: m.supported_parameters?.includes('reasoning') ?? false,
    tools: m.supported_parameters?.includes('tools') ?? false,
    image: m.architecture?.output_modalities?.includes('image') ?? false,
    price: Number(m.pricing?.prompt) * 1e6, // dollars per million input tokens
    outPrice: Number(m.pricing?.completion) * 1e6,
    context: m.context_length ?? 0,
    created: m.created ?? 0,
  }));
}

// The strongest families for each kind of work, best first. OpenRouter doesn't rate models, so this
// is the judgment; within a family the newest model wins. Only models that can use tools qualify.
const FAMILIES = {
  coding: [/anthropic\/claude-opus/, /anthropic\/claude-sonnet/, /openai\/gpt-[\d.]+-?(sol|codex)?(-pro)?$/, /google\/gemini-[\d.]+-(argon|pro)/, /moonshotai\/kimi/, /deepseek\/deepseek/, /qwen\/qwen[\d.]*-coder/, /z-ai\/glm/, /mistralai\/(devstral|codestral)/, /minimax\/minimax/],
  reasoning: [/openai\/gpt-[\d.]+-?(sol)?-pro/, /anthropic\/claude-opus/, /google\/gemini-[\d.]+-(pro|argon)/, /openai\/gpt-[\d.]+/, /deepseek\/deepseek/, /moonshotai\/kimi/, /qwen\/qwen/, /x-ai\/grok/],
  general: [/anthropic\/claude-(sonnet|opus)/, /openai\/gpt-[\d.]+/, /google\/gemini-[\d.]+-(pro|flash)/, /deepseek\/deepseek/, /moonshotai\/kimi/, /meta\/muse/, /mistralai\/mistral-large/],
  cheap: [/deepseek\/deepseek.*flash/, /google\/gemini-[\d.]+-flash/, /anthropic\/claude-haiku/, /minimax\/minimax.*flash/, /qwen\/qwen/, /mistralai\/mistral/, /inception\/mercury/],
};

// Up to `count` models for a purpose, best first, one per family (its newest).
export async function rankModels(purpose = 'coding', count = 5) {
  const families = FAMILIES[purpose] ?? FAMILIES.general;
  // Skip aliases ("~…-latest"), previews, dated snapshots, and free/batch variants.
  const usable = (await openRouterModels()).filter(
    (m) => m.tools && !m.image && !/^~|preview|customtools|:(free|batch|beta)$|-\d{4}$/.test(m.id) && m.price >= 0 && (purpose !== 'cheap' || m.price <= 0.5),
  );
  const picks = [];
  for (const family of families) {
    const best = usable.filter((m) => family.test(m.id) && !picks.includes(m)).sort((a, b) => b.created - a.created)[0];
    if (best) picks.push(best);
    if (picks.length >= count) break;
  }
  return picks;
}

// Music with Google's Lyria 3: a 30-second clip or a full-length song, as MP3 bytes. OpenRouter
// only returns audio when streamed; it arrives as base64 pieces in delta.audio.data.
export async function generateMusic(prompt, length = 'clip') {
  if (!config.openrouter.apiKey) throw new Error('OPENROUTER_API_KEY is empty in .env');
  const model = length === 'full' ? config.openrouter.songModel : config.openrouter.clipModel;
  const res = await fetch(`${OPENROUTER}/chat/completions`, {
    method: 'POST',
    headers: openRouterHeaders(),
    body: JSON.stringify({ model, stream: true, modalities: ['text', 'audio'], audio: { format: 'mp3' }, messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) throw new Error(`Music generation (${model}) failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const dec = new TextDecoder();
  let buf = '', audio = '', text = '';
  for await (const bytes of res.body) {
    buf += dec.decode(bytes, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:') || line.endsWith('[DONE]')) continue;
      const chunk = JSON.parse(line.slice(5));
      if (chunk.error) throw new Error(`Music generation: ${chunk.error.message ?? JSON.stringify(chunk.error)}`);
      const delta = chunk.choices?.[0]?.delta ?? {};
      if (delta.audio?.data) audio += delta.audio.data;
      if (delta.content) text += delta.content;
    }
  }
  if (!audio) throw new Error(`${model} returned no audio${text ? `: ${text.slice(0, 200)}` : ''}`);
  // Lyria times its lyrics ("[12.5:] line"); the timestamps aren't for reading.
  return { bytes: Buffer.from(audio, 'base64'), lyrics: text.replace(/\[\d+(\.\d+)?:?\]\s*/g, '').trim() };
}

// One-shot image generation. Returns PNG/JPEG bytes and any text the model added.
export async function generateImage(prompt) {
  if (!config.openrouter.apiKey) throw new Error('OPENROUTER_API_KEY is empty in .env');
  const res = await fetch(`${OPENROUTER}/chat/completions`, {
    method: 'POST',
    headers: openRouterHeaders(),
    body: JSON.stringify({ model: config.openrouter.imageModel, modalities: ['image', 'text'], messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`Image generation (${config.openrouter.imageModel}) failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const message = (await res.json()).choices?.[0]?.message ?? {};
  const url = message.images?.[0]?.image_url?.url;
  const m = url?.match(/^data:(image\/[\w+.-]+);base64,(.+)$/);
  if (!m) throw new Error(`${config.openrouter.imageModel} returned no image${message.content ? `: ${String(message.content).slice(0, 200)}` : ''}`);
  return { mime: m[1], bytes: Buffer.from(m[2], 'base64'), text: message.content || '' };
}

// One non-streamed step for a background helper: the model's message, with any tool calls.
export async function agentStep(messages, tools, model) {
  if (!config.openrouter.apiKey) throw new Error('Background helpers need OPENROUTER_API_KEY in .env');
  const res = await fetch(`${OPENROUTER}/chat/completions`, {
    method: 'POST',
    headers: openRouterHeaders(),
    body: JSON.stringify({ model, messages: messages.map(toOpenAI), tools, reasoning: { effort: 'medium', exclude: true } }),
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) throw new Error(`OpenRouter (${model}) failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  if (data.error) throw new Error(`OpenRouter: ${data.error.message ?? JSON.stringify(data.error)}`);
  const m = data.choices?.[0]?.message ?? {};
  return { content: m.content ?? '', tool_calls: m.tool_calls ?? [] };
}

// A fast JSON answer from whichever brain is on (no reasoning), for planning each reply / theater moments.
// fast: the planning step, on the small models (config.nvidia.planModels) in order, planMs each; anything else
// (memory, journal, dreams, theater) stays on the big model.
export async function quickJson(messages, { timeoutMs = 45_000, maxTokens, fast = false } = {}) {
  if (config.brain === 'ollama') return json(messages);
  if (config.brain === 'nvidia' && fast && config.nvidia.planModels?.length) {
    let lastErr;
    for (const model of config.nvidia.planModels) {
      try { return await nvidiaJson(messages, model, { timeoutMs: config.nvidia.planMs || 5000, maxTokens: 512 }); }
      catch (err) { lastErr = err; }
    }
    throw lastErr;
  }
  if (config.brain === 'nvidia') {
    // the big model, and if it fails (2026-11-25: "content safety screening is temporarily unavailable", 503, and
    // what Chris had said wasn't saved to her memory), the fallback models do the same job
    try {
      return await nvidiaJson(messages, config.nvidia.model, { timeoutMs, maxTokens });
    } catch (err) {
      for (const model of config.nvidia.fallbackModels || []) {
        try {
          const r = await nvidiaJson(messages, model, { timeoutMs: Math.min(timeoutMs, 30_000), maxTokens });
          try { (await import('./events.js')).activity('brain', { message: `${config.nvidia.model} failed (${err.message.slice(0, 80)}); ${model} did this job instead` }); } catch {}
          return r;
        } catch {}
      }
      throw err;
    }
  }
  return openRouterJson(messages, { timeoutMs });
}
// Exactly ONE model request, plain text, no tools and no fallback retry (2026-12-07, AI Evolution site: Chris wants
// one request per turn there, so it uses few tokens). Counted with her other NVIDIA calls.
export async function oneReply(messages, { model = config.nvidia.fallbackModels?.[0] || config.nvidia.model, maxTokens = 220, timeoutMs = 30_000, temperature = 0.6 } = {}) {
  if (!config.nvidia.apiKey) throw new Error('NVIDIA_API_KEY is empty in .env');
  noteNvidiaCall();
  const res = await fetch(`${config.nvidia.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: nvidiaHeaders(),
    body: JSON.stringify({ model, messages: messages.map(toOpenAI), temperature, top_p: 0.95, max_tokens: maxTokens, chat_template_kwargs: { enable_thinking: false } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`NVIDIA (${model}) failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return String((await res.json()).choices?.[0]?.message?.content ?? '').trim();
}
export async function nvidiaJson(messages, model, { timeoutMs, maxTokens, temperature = 0 }) {
  {
    if (!config.nvidia.apiKey) throw new Error('NVIDIA is the teacher, but NVIDIA_API_KEY is empty in .env');
    noteNvidiaCall();
    const res = await fetch(`${config.nvidia.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: nvidiaHeaders(),
      body: JSON.stringify({
        model,
        messages: messages.map(toOpenAI),
        temperature,
        max_tokens: Math.max(512, maxTokens ?? config.nvidia.maxTokens ?? 512),
        chat_template_kwargs: { enable_thinking: false },
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`NVIDIA planning failed (${model}, ${res.status}): ${(await res.text()).slice(0, 200)}`);
    const text = (await res.json()).choices?.[0]?.message?.content ?? '';
    try {
      return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
    } catch {
      return null;
    }
  }
}

// The Cores' teachers (2026-11-25): the free small models take turns, so the Cores learn from three models of two
// companies instead of Nemotron 120B. teacherReply writes what Lyra would say to a turn (plain text, no tools).
let teacherTurn = 0;
export function nextTeachers() {
  const list = config.nvidia.teacherModels?.length ? config.nvidia.teacherModels : config.nvidia.planModels || [];
  const i = teacherTurn++ % Math.max(1, list.length);
  return [...list.slice(i), ...list.slice(0, i)];
}
export async function teacherReply(messages, { timeoutMs = 15_000, maxTokens } = {}) {
  for (const model of nextTeachers()) {
    try {
      noteNvidiaCall();
      const res = await fetch(`${config.nvidia.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: nvidiaHeaders(),
        body: JSON.stringify({
          model, messages: messages.map(toOpenAI), temperature: 0.6, top_p: 0.95,
          max_tokens: maxTokens ?? config.nvidia.maxTokens ?? 256, chat_template_kwargs: { enable_thinking: false },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) continue;
      const text = String((await res.json()).choices?.[0]?.message?.content ?? '').trim();
      if (text) return { text, model };
    } catch {}
  }
  return null;
}
async function openRouterJson(messages, { timeoutMs }) {
  if (!config.openrouter.apiKey) throw new Error('OpenRouter is the brain, but OPENROUTER_API_KEY is empty in .env');
  const res = await fetch(`${OPENROUTER}/chat/completions`, {
    method: 'POST',
    headers: openRouterHeaders(),
    body: JSON.stringify({ model: config.openrouter.model, messages, response_format: { type: 'json_object' }, reasoning: { enabled: false }, temperature: 0 }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`OpenRouter planning failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const text = (await res.json()).choices?.[0]?.message?.content ?? '';
  try {
    return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    return null;
  }
}

// One-shot JSON completion on local Ollama, used for background memory extraction.
export async function json(messages) {
  const res = await ollama.chat({
    model: config.ollama.model,
    messages,
    format: 'json',
    think: false,
    keep_alive: KEEP_ALIVE,
    options: { num_ctx: config.ollama.numCtx }, // same as chat, or Ollama reloads the model
  });
  try {
    return JSON.parse(res.message.content);
  } catch {
    return null;
  }
}

// inputType: 'query' for recall, 'passage' when storing facts (NVIDIA retrieval models).
export async function embed(texts, { inputType = 'passage' } = {}) {
  const list = Array.isArray(texts) ? texts : [texts];
  if (config.embedder === 'ollama') {
    const res = await ollama.embed({ model: config.ollama.embedModel, input: list, keep_alive: KEEP_ALIVE });
    return res.embeddings;
  }
  if (!config.nvidia.apiKey) throw new Error('NVIDIA embeddings need NVIDIA_API_KEY in .env');
  noteNvidiaCall();
  const res = await fetch(`${config.nvidia.baseUrl}/embeddings`, {
    method: 'POST',
    headers: nvidiaHeaders(),
    body: JSON.stringify({
      model: config.nvidia.embedModel,
      input: list,
      input_type: inputType === 'query' ? 'query' : 'passage',
      encoding_format: 'float',
      truncate: 'END',
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`NVIDIA embeddings failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const rows = [...(data.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  if (rows.length !== list.length) throw new Error(`NVIDIA embeddings returned ${rows.length} vectors for ${list.length} inputs`);
  return rows.map((r) => r.embedding);
}

export async function listModels() {
  try {
    const { models } = await ollama.list();
    return models.map((m) => ({ name: m.name, size: m.size, family: m.details?.family, capabilities: m.capabilities ?? [] }));
  } catch {
    return [];
  }
}

export async function checkOllama() {
  // Only required when Ollama is the teacher or the embedder.
  if (config.brain !== 'ollama' && config.embedder !== 'ollama') return;
  const { models } = await ollama.list();
  const names = new Set(models.map((m) => m.name));
  const has = (n) => names.has(n) || names.has(`${n}:latest`);
  const need = [];
  if (config.brain === 'ollama') need.push(config.ollama.model);
  if (config.embedder === 'ollama') need.push(config.ollama.embedModel);
  for (const m of need) {
    if (!has(m)) throw new Error(`Ollama model "${m}" not found. Run: ollama pull ${m}`);
  }
}

// Index just past the first sentence terminator followed by whitespace, or -1.
// Requires a few characters so "Mr." or "1." at the very start don't split.
function findSentenceEnd(text) {
  const re = /[.!?…]+["')\]]*\s|\n+/g;
  let m;
  while ((m = re.exec(text))) {
    if (m.index >= 12 || m[0].startsWith('\n')) return m.index + m[0].length;
  }
  return -1;
}
