// Retrieval-Augmented Generation core: model discovery, embeddings, hybrid retrieval, generation.
import { KB } from './kb.js';
import { SYSTEM_PROMPT, RESPONSE_SCHEMA } from './prompt.js';

const API = 'https://generativelanguage.googleapis.com/v1beta';
const TOP_K = 5;

// ---------- small helpers ----------
class GeminiError extends Error {
  constructor(status, body) { super(`Gemini ${status}: ${String(body).slice(0, 300)}`); this.status = status; }
}

async function gemini(path, { method = 'POST', body, key, retry = true, timeoutMs = 15000 }) {
  for (let attempt = 0; attempt < (retry ? 2 : 1); attempt++) {
    let res;
    try {
      res = await fetch(`${API}/${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs), // never let one slow call hang the chat
      });
    } catch (e) {
      throw new GeminiError(504, `Timed out or network error after ${timeoutMs} ms: ${e.message}`);
    }
    if (res.ok) return res.json();
    const text = await res.text();
    // Retry once on rate limit / overload.
    if ((res.status === 429 || res.status === 503) && retry && attempt === 0) { await new Promise(r => setTimeout(r, 1500)); continue; }
    throw new GeminiError(res.status, text);
  }
}

// ---------- model discovery (survives Google renaming/retiring models) ----------
let modelCache = null; // { chat: [ids], embed: id|null }

const CHAT_PREFERENCE = (name) => {
  // Higher is better. Stable "gemini-X.Y-flash" first, newest version first.
  const m = name.match(/^gemini-(\d+(?:\.\d+)?)-flash(.*)$/);
  if (!m) return -1;
  const version = parseFloat(m[1]);
  const suffix = m[2];
  if (/(image|tts|live|audio|thinking|computer|exp)/.test(suffix)) return -1;
  let score = version * 10;
  if (suffix === '') score += 1000;            // stable flash
  else if (suffix === '-preview' || /^-preview/.test(suffix)) score += 500;
  else if (/^-lite$/.test(suffix)) score += 200; // flash-lite as a backup
  else return -1;
  return score;
};

export async function discoverModels(key) {
  if (modelCache) return modelCache;
  const envChat = process.env.GEMINI_MODEL?.trim();
  const envEmbed = process.env.GEMINI_EMBED_MODEL?.trim();
  let available = [];
  try {
    let pageToken = '';
    do {
      const data = await gemini(`models?pageSize=200${pageToken ? `&pageToken=${pageToken}` : ''}`, { method: 'GET', key, timeoutMs: 6000 });
      available.push(...(data.models || []));
      pageToken = data.nextPageToken || '';
    } while (pageToken);
  } catch (e) {
    console.error('Model listing failed:', e.message);
  }
  const names = (m) => m.name.replace(/^models\//, '');
  const chatCandidates = available
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(names)
    .filter(n => CHAT_PREFERENCE(n) > 0)
    .sort((a, b) => CHAT_PREFERENCE(b) - CHAT_PREFERENCE(a));
  const embedAvailable = available
    .filter(m => (m.supportedGenerationMethods || []).some(x => /embed/i.test(x)))
    .map(names);
  const embedPick = envEmbed
    || ['gemini-embedding-001', 'text-embedding-004'].find(n => embedAvailable.includes(n))
    || embedAvailable.find(n => /embedding/.test(n) && !/exp/.test(n))
    || null;

  const chat = [...new Set([envChat, ...chatCandidates, 'gemini-2.5-flash'].filter(Boolean))];
  modelCache = { chat, embed: embedPick, listed: available.length };
  return modelCache;
}

// ---------- keyword retrieval (BM25) — always available, no API needed ----------
const STOP = new Set('a an the and or of to in on for is are be can i my me you your it do does with at by from this that what how when which who will would should could about as if into our we they them their there was were has have had not no yes up out so than then too very just also any get got'.split(' '));
const stem = (t) => t.length > 4 ? t.replace(/(ing|ed|es|s)$/, '') : t;
// A few everyday synonyms so the keyword backup still works when embeddings are down.
const SYN = {
  weigh: 'weight', heavy: 'weight', light: 'weight', wash: 'clean', dirty: 'clean', deliver: 'delivery shipping',
  arrive: 'delivery dispatch', ship: 'shipping delivery', refund: 'refund return', exchange: 'exchange size',
  broke: 'defect warranty', broken: 'defect warranty', split: 'split crack defect', fit: 'fit size', big: 'size',
  small: 'size', wide: 'width wide', narrow: 'width narrow', pain: 'condition medical', hurt: 'condition medical',
  doctor: 'medical condition', human: 'support team', agent: 'support team', complaint: 'complaint grievance',
  cash: 'cod', pay: 'payment', cost: 'price', price: 'price', water: 'water wet', rain: 'water wet', shower: 'water shower',
};
const tokenize = (s) => {
  const raw = String(s).toLowerCase().replace(/₹/g, ' rupees ').match(/[a-z0-9]+/g) || [];
  const out = [];
  for (const t of raw) {
    if (STOP.has(t) || t.length < 2) continue;
    out.push(stem(t));
    if (SYN[t]) SYN[t].split(' ').forEach(x => out.push(stem(x)));
  }
  return out;
};

const docs = KB.map(c => tokenize(`${c.docTitle} ${c.heading} ${c.heading} ${c.text}`));
const avgLen = docs.reduce((s, d) => s + d.length, 0) / docs.length;
const df = new Map();
docs.forEach(d => new Set(d).forEach(t => df.set(t, (df.get(t) || 0) + 1)));

function bm25Scores(query) {
  const q = tokenize(query);
  const k1 = 1.4, b = 0.75, N = docs.length;
  return docs.map(d => {
    const tf = new Map();
    d.forEach(t => tf.set(t, (tf.get(t) || 0) + 1));
    let s = 0;
    for (const t of q) {
      const f = tf.get(t); if (!f) continue;
      const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
      s += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.length / avgLen));
    }
    return s;
  });
}

// ---------- vector retrieval (Gemini embeddings) ----------
let kbVectors = null; // cached per warm server instance

const chunkText = (c) => `${c.docTitle} — ${c.heading}\n${c.text}`;

async function ensureKbVectors(key, model) {
  if (kbVectors) return kbVectors;
  const requests = KB.map(c => ({
    model: `models/${model}`,
    content: { parts: [{ text: chunkText(c) }] },
    taskType: 'RETRIEVAL_DOCUMENT',
    title: `${c.docTitle} ${c.section}`,
  }));
  const data = await gemini(`models/${model}:batchEmbedContents`, { body: { requests }, key, timeoutMs: 10000 });
  kbVectors = data.embeddings.map(e => e.values);
  return kbVectors;
}

const cosine = (a, b) => {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
};

export async function retrieve(query, { key, embedModel }) {
  const bm = bm25Scores(query);
  const maxBm = Math.max(...bm, 0);
  let vec = null, mode = 'keyword (BM25)';
  if (key && embedModel) {
    try {
      const vectors = await ensureKbVectors(key, embedModel);
      const q = await gemini(`models/${embedModel}:embedContent`, {
        body: { content: { parts: [{ text: query }] }, taskType: 'RETRIEVAL_QUERY' }, key, timeoutMs: 6000,
      });
      vec = vectors.map(v => cosine(v, q.embedding.values));
      mode = 'hybrid (embeddings 70% + BM25 30%)';
    } catch (e) {
      console.error('Embedding failed, using BM25 only:', e.message);
    }
  }
  const scored = KB.map((c, i) => {
    const kw = maxBm > 0 ? bm[i] / maxBm : 0;
    const score = vec ? 0.7 * vec[i] + 0.3 * kw : kw;
    return { chunk: c, score, vector: vec ? vec[i] : null, keyword: kw };
  }).sort((a, b) => b.score - a.score);
  return { mode, hits: scored.slice(0, TOP_K) };
}

// ---------- generation ----------
const COOL = new Map(); // model -> time until which we skip it
export async function generate({ key, models, history, message, hits }) {
  const context = hits.map(h => `[${h.chunk.id}] ${h.chunk.docTitle} ${h.chunk.section} — ${h.chunk.heading}\n${h.chunk.text}`).join('\n\n');
  const contents = [
    ...history.slice(-6).map(t => ({ role: t.role === 'user' ? 'user' : 'model', parts: [{ text: String(t.text).slice(0, 1500) }] })),
    { role: 'user', parts: [{ text: `CONTEXT (official Kosh information, retrieved for this question):\n${context}\n\nCUSTOMER QUESTION:\n${message}` }] },
  ];
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents,
    generationConfig: { temperature: 0.2, responseMimeType: 'application/json', responseSchema: RESPONSE_SCHEMA, maxOutputTokens: 2048 },
  };
  // Keep "thinking" low: support answers are lookups, and long thinking makes replies slow.
  const thinkingFor = (model) => /^gemini-[3-9]/.test(model) ? { thinkingLevel: 'low' }
    : /^gemini-2\.5-flash/.test(model) ? { thinkingBudget: 0 } : null;
  const callModel = async (model) => {
    const t = thinkingFor(model);
    if (t) {
      try {
        return await gemini(`models/${model}:generateContent`, { body: { ...body, generationConfig: { ...body.generationConfig, thinkingConfig: t } }, key, retry: false });
      } catch (e) {
        if (e.status !== 400) throw e; // unsupported thinking setting → retry without it
      }
    }
    return gemini(`models/${model}:generateContent`, { body, key, retry: false });
  };
  let lastErr;
  const started = Date.now();
  const live = models.chat.filter(m => !(COOL.get(m) > Date.now()));
  for (const model of (live.length ? live : models.chat)) {
    if (Date.now() - started > 25000) break; // overall time budget
    try {
      const data = await callModel(model);
      const text = data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
      if (!text) {
        const reason = data.candidates?.[0]?.finishReason || data.promptFeedback?.blockReason || 'empty';
        throw new GeminiError(200, `No text returned (${reason})`);
      }
      const parsed = JSON.parse(text.replace(/^```json\s*|```$/g, ''));
      // Remember the working model so later requests try it first.
      models.chat = [model, ...models.chat.filter(m => m !== model)];
      return { parsed, model };
    } catch (e) {
      lastErr = e;
      // Model missing/retired, not in this key's quota, overloaded, or bad JSON → try the next candidate.
      const tryNext = e instanceof SyntaxError || [404, 403, 429, 500, 503, 504].includes(e.status)
        || (e.status === 400 && /model/i.test(e.message)) || e.status === 200;
      // Rate-limited, out of quota or missing → rest this model for 10 minutes so later chats skip it instantly.
      if ([404, 403, 429].includes(e.status)) COOL.set(model, Date.now() + 10 * 60 * 1000);
      if (tryNext) { console.error(`Model ${model} failed (${e.status || e.name}); trying next`); continue; }
      throw e;
    }
  }
  throw lastErr || new Error('No working Gemini model');
}
