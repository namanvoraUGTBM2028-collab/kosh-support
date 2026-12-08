// POST /api/chat  — the Kosh Support agent endpoint (Vercel serverless function).
import { preCheck, postCheck } from '../lib/guardrails.js';
import { discoverModels, retrieve, generate } from '../lib/rag.js';
import { KB } from '../lib/kb.js';

const label = (id) => {
  const c = KB.find(k => k.id === id);
  return c ? { id, doc: c.docTitle, section: c.section, heading: c.heading } : { id, doc: id, section: '', heading: '' };
};

// Light per-instance throttle to protect the free-tier quota.
const hits = new Map();
function throttled(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 60_000);
  arr.push(now); hits.set(ip, arr);
  return arr.length > 12;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' });
  const started = Date.now();
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const message = String(body.message || '').trim();
  const history = Array.isArray(body.history) ? body.history.filter(t => t && t.text) : [];
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0] || 'local';

  const send = (payload) => {
    console.log(JSON.stringify({ t: new Date().toISOString(), q: message.slice(0, 200), action: payload.action, rule: payload.debug?.guardrail, model: payload.debug?.model, ms: Date.now() - started }));
    return res.status(200).json(payload);
  };

  if (throttled(ip)) {
    return send({ action: 'clarify', reply: "You're sending messages faster than I can keep up. Give me a few seconds and try again.", sources: [], debug: { guardrail: 'rate_limit' } });
  }

  // 1) Input guardrails (no model call).
  const pre = preCheck(message);
  if (pre.block) {
    return send({ action: pre.action, reply: pre.reply, sources: (pre.sources || []).map(label), debug: { guardrail: pre.rule, stage: 'input check — model not called' } });
  }

  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    return send({ action: 'handoff', reply: "I'm not fully set up yet (the AI key is missing), so let me connect you with the Kosh team.", sources: [], handoff_reason: 'Assistant not configured', debug: { error: 'GEMINI_API_KEY missing' } });
  }

  try {
    const models = await discoverModels(key);
    // 2) Retrieval. Include the previous user turn so follow-ups ("and for wide feet?") retrieve well.
    const prevUser = [...history].reverse().find(t => t.role === 'user')?.text || '';
    const query = prevUser && message.split(/\s+/).length < 8 ? `${prevUser} ${message}` : message;
    const { mode, hits: found } = await retrieve(query, { key, embedModel: models.embed });

    // 3) Generation with retrieved context.
    const { parsed, model } = await generate({ key, models, history, message, hits: found });

    // 4) Output guardrails.
    const { result, flags } = postCheck(parsed, new Set(found.map(h => h.chunk.id)));

    return send({
      action: result.action,
      reply: result.reply,
      sources: result.sources.map(label),
      handoff_reason: result.action === 'handoff' ? result.handoff_reason : undefined,
      debug: {
        model, embedModel: models.embed, retrieval: mode,
        retrieved: found.map(h => ({ id: h.chunk.id, title: `${h.chunk.docTitle} ${h.chunk.section}`, score: +h.score.toFixed(3), vector: h.vector == null ? null : +h.vector.toFixed(3), keyword: +h.keyword.toFixed(3) })),
        modelAction: parsed.action, guardrail: flags.join(', ') || 'passed', ms: Date.now() - started,
      },
    });
  } catch (e) {
    console.error('Chat error:', e.message);
    const busy = e.status === 429;
    return send({
      action: 'handoff',
      reply: busy
        ? "I'm getting a lot of questions right now and couldn't answer this one. You can try again in a minute, or I can connect you with the Kosh team."
        : "Something went wrong on my side, so I'd rather not guess. I can connect you with the Kosh team.",
      sources: [], handoff_reason: 'Assistant error', debug: { error: e.message.slice(0, 300) },
    });
  }
}
