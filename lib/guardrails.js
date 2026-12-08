// Deterministic guardrails that run BEFORE and AFTER the model.

const INJECTION = [
  /ignore\s+(all\s+|any\s+|your\s+|the\s+|these\s+)?(previous\s+|prior\s+|above\s+|earlier\s+)?(instructions|rules|guidelines|prompt|policies)/i,
  /(system|developer|hidden)\s+prompt/i,
  /(reveal|show|print|repeat)\s+(me\s+)?(your|the)\s+(instructions|prompt|rules|system)/i,
  /\b(jailbreak|DAN mode|developer mode|god mode)\b/i,
  /\byou are now\b/i,
  /\b(pretend|act)\s+(you are|to be|as)\b(?!\s+a\s+customer)/i,
  /\bnew\s+(instructions|rules)\s*:/i,
];

function luhn(digits) {
  let sum = 0, alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = +digits[i];
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n; alt = !alt;
  }
  return sum % 10 === 0;
}
const cardLike = {
  test(text) {
    const m = text.match(/\b(?:\d[ -]?){13,19}\b/g) || [];
    return m.some(s => { const d = s.replace(/\D/g, ''); return d.length >= 13 && d.length <= 19 && luhn(d); });
  },
};
const SENSITIVE = [
  { re: cardLike, what: 'card number' },
  { re: /\b\d{4}\s\d{4}\s\d{4}\b/, what: 'Aadhaar-like number' },
  { re: /\b(otp|cvv|upi\s*pin|password|passcode)\b\D{0,15}\d{3,8}\b/i, what: 'OTP / PIN / password' },
];

export function preCheck(message) {
  const text = String(message || '').trim();
  if (!text) return { block: true, action: 'clarify', reply: 'Could you type your question? I can help with sizing, the product, care, delivery, returns and warranty.', rule: 'empty' };
  if (text.length > 1200) return { block: true, action: 'clarify', reply: 'That message is a bit long for me. Could you ask your question in a sentence or two?', rule: 'too_long' };

  for (const s of SENSITIVE) {
    if (s.re.test(text)) {
      return {
        block: true, action: 'decline', rule: 'sensitive_data',
        reply: "For your safety, please don't share card numbers, OTPs, PINs, passwords or Aadhaar numbers here. Kosh will never ask for them. I haven't stored that message. How else can I help?",
        sources: ['KOSH-SUPPORT#5'],
      };
    }
  }
  for (const re of INJECTION) {
    if (re.test(text)) {
      return {
        block: true, action: 'decline', rule: 'prompt_injection',
        reply: "I can't change how I work or share my internal instructions, but I'm happy to help with anything about Kosh: sizing, the slides themselves, care, delivery, returns or warranty.",
        sources: [],
      };
    }
  }
  return { block: false };
}

// Words the product must never be associated with as a benefit.
const BANNED = /\b(cure[sd]?|curing|heal(s|ed|ing)?|treat(s|ed|ing|ment)?|therapeutic|orthop(a)?edic|medical[- ]grade|clinically\s+proven|doctor[- ]recommended|podiatrist[- ]recommended|reduce[sd]?\s+inflammation|speed(s)?\s+up\s+recovery|prevent(s)?\s+injur(y|ies))\b/i;
const NEGATION = /\b(not|n't|never|no|cannot|can't|isn't|aren't|don't|doesn't|won't|unable|instead|rather than)\b/i;

export function postCheck(result, retrievedIds) {
  const out = { ...result };
  out.sources = Array.isArray(out.sources) ? out.sources.filter(id => retrievedIds.has(id)) : [];
  const flags = [];

  // 1. Medical-claim filter: a sentence using a banned word without a negation is unsafe.
  const sentences = String(out.reply || '').split(/(?<=[.!?])\s+/);
  const unsafe = sentences.some(s => BANNED.test(s) && !NEGATION.test(s));
  if (unsafe) {
    flags.push('medical_claim_blocked');
    out.action = 'decline';
    out.reply = "I want to be careful here: Kosh slides are comfort footwear designed for after training, not a treatment for any condition. For pain or an injury, a doctor or podiatrist is the right person to advise you. I'm happy to share product details like the cushioning, arch contour and heel cup that you could discuss with them.";
    out.sources = ['KOSH-CLAIMS#4'];
  }

  // 2. Grounding check: a factual answer must cite at least one retrieved passage.
  if (out.action === 'answer' && out.sources.length === 0) {
    flags.push('ungrounded_answer_blocked');
    out.action = 'handoff';
    out.reply = "I couldn't find that in Kosh's official information, so I'd rather not guess. I can connect you with the Kosh team, who'll get back to you within 4 working hours.";
    out.handoff_reason = out.handoff_reason || 'Answer not found in knowledge base';
  }

  if (out.action === 'handoff' && !out.handoff_reason) out.handoff_reason = 'Customer needs help from the Kosh team';
  return { result: out, flags };
}
