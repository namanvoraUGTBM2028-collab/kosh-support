// GET /api/health — confirms the key works and shows which Gemini models the bot will use.
import { discoverModels } from '../lib/rag.js';
import { KB } from '../lib/kb.js';

export default async function handler(req, res) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(200).json({ ok: false, problem: 'GEMINI_API_KEY is not set in Vercel → Settings → Environment Variables' });
  try {
    const m = await discoverModels(key);
    res.status(200).json({ ok: m.listed > 0, modelsVisibleToKey: m.listed, chatModelsInOrder: m.chat, embeddingModel: m.embed, kbChunks: KB.length });
  } catch (e) {
    res.status(200).json({ ok: false, problem: e.message });
  }
}
