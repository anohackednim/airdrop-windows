/**
 * Smart Clipboard Shield (Akıllı Pano Kalkanı).
 * Prevents accidental syncing of sensitive secrets (API keys, JWTs, private keys,
 * Luhn-valid credit cards, password-manager copies) when clipboard sharing is enabled.
 */

const PASSWORD_MANAGERS = [
  '1password', 'bitwarden', 'keepass', 'keepassxc', 'dashlane',
  'lastpass', 'nordpass', 'protonpass', 'enpass', 'roboform',
];

const SECRET_PATTERNS = [
  { name: 'private-key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: 'openai-key', re: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: 'github-token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: 'aws-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'google-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'slack-token', re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { name: 'stripe-key', re: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/ },
  { name: 'bearer-auth', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}\b/i },
];

function luhnCheck(digits) {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function hasCreditCard(text) {
  const candidates = text.match(/(?:\d[ -]?){13,19}/g);
  if (!candidates) return false;
  for (const c of candidates) {
    const digits = c.replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhnCheck(digits)) {
      return true;
    }
  }
  return false;
}

function shannonEntropy(str) {
  const counts = Object.create(null);
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    counts[ch] = (counts[ch] || 0) + 1;
  }
  let ent = 0;
  for (const k in counts) {
    const p = counts[k] / str.length;
    ent -= p * Math.log2(p);
  }
  return ent;
}

function looksLikePassword(text) {
  const trimmed = text.trim();
  // Single token, no spaces, 10..64 chars, not a URL, high entropy + mixed character classes
  if (trimmed.length < 10 || trimmed.length > 64) return false;
  if (/\s/.test(trimmed)) return false;
  if (/^https?:\/\//i.test(trimmed) || /^[a-z]:\\/i.test(trimmed)) return false;
  const classes =
    (/[a-z]/.test(trimmed) ? 1 : 0) +
    (/[A-Z]/.test(trimmed) ? 1 : 0) +
    (/[0-9]/.test(trimmed) ? 1 : 0) +
    (/[^a-zA-Z0-9]/.test(trimmed) ? 1 : 0);
  if (classes >= 3 && shannonEntropy(trimmed) >= 3.6) return true;
  if (classes === 4 && trimmed.length >= 8) return true;
  return false;
}

/**
 * Inspects clipboard text before syncing to paired phones.
 * @param {string} text
 * @param {{ sourceApp?: string }} [ctx]
 * @returns {{ safe: boolean, reason: string | null }}
 */
function inspectClipboard(text, ctx = {}) {
  if (!text || typeof text !== 'string') return { safe: false, reason: 'empty' };
  const app = (ctx.sourceApp || '').toLowerCase();
  if (app && PASSWORD_MANAGERS.some((pm) => app.includes(pm))) {
    return { safe: false, reason: 'password-manager' };
  }
  for (const pat of SECRET_PATTERNS) {
    if (pat.re.test(text)) {
      return { safe: false, reason: pat.name };
    }
  }
  if (hasCreditCard(text)) {
    return { safe: false, reason: 'credit-card' };
  }
  if (looksLikePassword(text)) {
    return { safe: false, reason: 'password-like' };
  }
  return { safe: true, reason: null };
}

/**
 * Telefona gösterilebilecek son pano metnini tutar. Kalkanın engellediği metin hiç saklanmaz,
 * böylece sonradan bağlanan telefona da gidemez.
 */
class ClipTracker {
  constructor() {
    this.last = '';   // yalnızca değişiklik algılamak için
    this.shared = ''; // telefona gidebilecek metin
  }

  /** @returns {string} yeni ve güvenli metin; yoksa '' */
  observe(text, ctx) {
    if (text === this.last) return '';
    this.last = text;
    this.shared = text.trim() && inspectClipboard(text, ctx).safe ? text : '';
    return this.shared;
  }

  /** Uygulamanın panoya kendi yazdığı metin: telefona geri gönderilmez. */
  setOwn(text) {
    this.last = text;
    this.shared = '';
  }
}

module.exports = { inspectClipboard, luhnCheck, ClipTracker };
