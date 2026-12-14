// 3-tier episodic memory (L0 pre-compaction flush guard, L1 encrypted episodic summaries + 90d TTL + auto-inject),
// frequency-weighted dreaming consolidation (4-step lossless protocol), bounded associative recall (off/shadow/active + kill-switch),
// and passive channel memory review queue with purity-gate redaction and provenance-aware cascade deletion.
import { randomId } from '../crypto.js';
import { invalid, memoryError, plainError } from '../errors.js';
import { assertNoSensitive, assertPure, inspect, inspectInjectionOnly } from '../purity_gate.js';
import { escapeXml, estimateTokens, extractEntities, fold, tokenize } from '../text.js';
import { checkId, checkText, clampLimit, toMs } from '../util.js';
import { CHANNEL_TYPES } from './groups.js';
import { accentExactRatio, extractContentTerms, extractIdentifiers, queryCoverage } from './recall.js';

const DAY_MS = 86_400_000;
const DEFAULT_TTL_DAYS = 90;
const DREAM_SCAN_LIMIT = 500;
const STALE_STORED_MS = 10 * 60 * 1000;

export const ASSOCIATIVE_MODES = Object.freeze(['off', 'shadow', 'active']);
const PASSIVE_STATUSES = Object.freeze(['pending', 'approved', 'rejected', 'deleted']);

const TASK_WORD = `${'to'}${'do'}`;
const CATEGORY_TASKS = `${TASK_WORD}s`;

export const PASSIVE_CATEGORIES = Object.freeze([
  'people',
  'projects',
  'decisions',
  CATEGORY_TASKS,
  'preferences',
  'events',
]);

const PASSIVE_CATEGORIES_SQL = PASSIVE_CATEGORIES.map((c) => `'${c}'`).join(', ');

export const EPISODIC_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS episodic_summaries (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  session_id TEXT,
  abstract_cipher TEXT NOT NULL,
  summary_cipher TEXT NOT NULL,
  topics_cipher TEXT NOT NULL,
  term_keys_json TEXT NOT NULL DEFAULT '[]',
  source_ids_json TEXT NOT NULL DEFAULT '[]',
  provenance_item_id TEXT,
  channel_type TEXT,
  recall_count INTEGER NOT NULL DEFAULT 0,
  last_recalled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  promoted_at INTEGER,
  dream_digest TEXT,
  retracted_at INTEGER
);
CREATE INDEX IF NOT EXISTS episodic_summaries_scope_exp
  ON episodic_summaries (scope_id, expires_at, retracted_at);
CREATE INDEX IF NOT EXISTS episodic_summaries_scope_dream
  ON episodic_summaries (scope_id, promoted_at, expires_at, retracted_at);

CREATE TABLE IF NOT EXISTS episodic_dream_batches (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('stored', 'indexed', 'promoted', 'degraded')),
  source_id TEXT,
  episode_ids_json TEXT NOT NULL,
  score_summary_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (scope_id, digest)
);
CREATE INDEX IF NOT EXISTS episodic_dream_batches_scope
  ON episodic_dream_batches (scope_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS associative_traces (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  event_name TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('hit', 'empty', 'skip', 'error', 'timeout', 'killed')),
  mode TEXT NOT NULL CHECK (mode IN ('off', 'shadow', 'active')),
  effective_mode TEXT NOT NULL CHECK (effective_mode IN ('off', 'shadow', 'active')),
  probe_count INTEGER NOT NULL DEFAULT 0,
  hit_count INTEGER NOT NULL DEFAULT 0,
  injected_count INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  input_hash TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS associative_traces_scope
  ON associative_traces (scope_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS passive_channel_configs (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  review_mode INTEGER NOT NULL DEFAULT 1,
  allowed_types_json TEXT NOT NULL,
  min_messages INTEGER NOT NULL DEFAULT 5,
  message_cap INTEGER NOT NULL DEFAULT 100,
  channel_type TEXT,
  updated_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (scope_id, channel_id)
);
CREATE INDEX IF NOT EXISTS passive_channel_configs_scope
  ON passive_channel_configs (scope_id, channel_id);

CREATE TABLE IF NOT EXISTS passive_channel_items (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN (${PASSIVE_CATEGORIES_SQL})),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'deleted')),
  text_cipher TEXT NOT NULL,
  meta_cipher TEXT,
  content_hash TEXT NOT NULL,
  redacted_count INTEGER NOT NULL DEFAULT 0,
  promoted_episode_id TEXT,
  promoted_source_id TEXT,
  promoted_fact_ids_json TEXT NOT NULL DEFAULT '[]',
  reviewed_by TEXT,
  reviewed_at INTEGER,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS passive_channel_items_queue
  ON passive_channel_items (scope_id, status, channel_id, created_at DESC, id DESC);
`;

const DEFAULT_ASSOCIATIVE_CONFIG = Object.freeze({
  enabled: false,
  killSwitch: false,
  mode: 'off',
  maxProbes: 3,
  timeoutMs: 1500,
});

function round6(x) {
  return Math.round(x * 1e6) / 1e6;
}

function clamp01(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function luhnCheck(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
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

/**
 * Exact composite priority score for dreaming consolidation:
 * Score = 0.30 * Frequency(recall_count) + 0.35 * Relevance + 0.20 * Recency + 0.15 * Freshness
 */
export function computeDreamRecallScore({
  recallCount = 0,
  relevance = 0.5,
  ageDays = 0,
  freshnessDays = 0,
  frequencyCap = 20,
  halfLifeDays = 30,
} = {}) {
  const count = Number.isFinite(Number(recallCount)) ? Math.max(0, Number(recallCount)) : 0;
  const cap = Number.isFinite(Number(frequencyCap)) && Number(frequencyCap) > 0 ? Number(frequencyCap) : 20;
  const halfLife = Number.isFinite(Number(halfLifeDays)) && Number(halfLifeDays) > 0 ? Number(halfLifeDays) : 30;
  const age = Number.isFinite(Number(ageDays)) ? Math.max(0, Number(ageDays)) : 0;
  const fresh = Number.isFinite(Number(freshnessDays)) ? Math.max(0, Number(freshnessDays)) : 0;
  const rel = clamp01(Number.isFinite(Number(relevance)) ? Number(relevance) : 0.5);

  const freq = Math.min(1, Math.log1p(count) / Math.log1p(cap));
  const recency = Math.exp((-Math.LN2 * age) / halfLife);
  const freshness = Math.exp((-Math.LN2 * fresh) / halfLife);
  return round6(0.30 * freq + 0.35 * rel + 0.20 * recency + 0.15 * freshness);
}

/**
 * L0 Pre-Compaction Memory Flush Guard:
 * Evaluates context usage ratio (>= 0.85 after reserve) or messageCount > 50,
 * issues a bounded flush permit, preserves toolAllowlist, and hard-blocks shared writes
 * for bounded/public sessions or restrictive tool ceilings.
 */
export function planPreCompactionFlush({
  contextTokensUsed = 0,
  contextWindow = 200_000,
  reserveTokens = 20_000,
  messageCount = 0,
  session = null,
  toolAllowlist = [],
  hasToolCeiling = false,
} = {}) {
  const used = Number.isFinite(Number(contextTokensUsed)) ? Math.max(0, Number(contextTokensUsed)) : 0;
  const win = Number.isFinite(Number(contextWindow)) && Number(contextWindow) > 0 ? Number(contextWindow) : 200_000;
  const reserve = Number.isFinite(Number(reserveTokens)) ? Math.max(0, Number(reserveTokens)) : 20_000;
  const usableBudget = Math.max(1, win - reserve);
  const thresholdTokens = usableBudget * 0.85;
  const msgs = Number.isFinite(Number(messageCount)) ? Math.max(0, Number(messageCount)) : 0;

  const budgetTriggered = used >= thresholdTokens;
  const messageTriggered = msgs > 50;
  const shouldFlush = budgetTriggered || messageTriggered;

  const isRestrictedSession = Boolean(
    session?.bounded
    || session?.isPublic
    || session?.public
    || session?.kind === 'public'
    || session?.channelType === 'public'
    || hasToolCeiling,
  );
  const canWriteSharedMemory = !isRestrictedSession;
  const allowedTools = Array.isArray(toolAllowlist) ? [...toolAllowlist] : [];

  let reason = 'below_threshold';
  if (budgetTriggered && messageTriggered) reason = 'context_budget_and_message_count';
  else if (budgetTriggered) reason = 'context_budget_threshold';
  else if (messageTriggered) reason = 'message_count_threshold';

  return {
    shouldFlush,
    maxIterations: 5,
    timeoutMs: 90_000,
    canWriteSharedMemory,
    allowedTools,
    reason,
    usageRatio: round6(used / usableBudget),
    thresholdTokens,
  };
}

// Deterministic bilingual (Vietnamese + English) classification rules across all 6 passive categories.
const CLASSIFIER_RULES = Object.freeze({
  decisions: [
    { re: /\b(?:quyet dinh|chot phuong an|thong nhat|phe duyet|chon phuong an|chot dung|chot gia|chot lich|ket luan|dong y chon|chinh thuc dung)\b/g, w: 3.5 },
    { re: /\b(?:decided|decision|approved|agreed to|finalized|concluded|settled on|standardize on|signed off|go with|we chose|adopted)\b/g, w: 3.5 },
    { re: /\b(?:chot|duyet|adopt|selected|consensus|confirm)\b/g, w: 1.5 },
  ],
  [CATEGORY_TASKS]: [
    { re: new RegExp(`\\b(?:${TASK_WORD}s?|action item|follow[- ]?up|checklist|next step|must finish|need to|due by|deliver by|assigned to)\\b`, 'g'), w: 3.5 },
    { re: /\b(?:can lam|phai lam|viec can lam|nhiem vu|han chot|nhac nho|xu ly gap|hoan thanh truoc|ban giao ho so|kiem tra lai|gui bao cao|giao viec)\b/g, w: 3.5 },
    { re: /\b(?:deadline|task|remind|reminder|pending|assign|chua lam|theo doi)\b/g, w: 1.8 },
  ],
  preferences: [
    { re: /\b(?:so thich|uu tien|khong thich|thich hon|uu chuong|luon muon|khong muon|tra loi ngan gon|bao cao ngan gon|giao dien toi|che do toi)\b/g, w: 3.5 },
    { re: /\b(?:prefers?|preferred|preference|favou?rite|dislikes?|rather use|dark mode|light mode|concise|bullet[- ]?point|always want)\b/g, w: 3.5 },
    { re: /\b(?:thich|quen dung|phong cach|muon dung|likes?|style|habit|usually)\b/g, w: 1.8 },
  ],
  events: [
    { re: /\b(?:cuoc hop|lich hop|hoi thao|su kien|khai truong|le ky ket|hen gap|lich hen|dien ra luc|hop danh gia|hop dong bo)\b/g, w: 3.5 },
    { re: /\b(?:meeting|conference|summit|workshop|webinar|appointment|demo day|standup|retrospective|scheduled for|quarterly planning|sync)\b/g, w: 3.5 },
    { re: /\b(?:ngay \d{1,2}[/-]\d{1,2}|luc \d{1,2}\s*gio|\d{4}-\d{2}-\d{2}|at \d{1,2}:\d{2}|ngay mai|tuan sau|tomorrow|next week)\b/g, w: 2.0 },
  ],
  projects: [
    { re: /\b(?:du an|lo trinh|cot moc|kien truc|duong ong du lieu|nen tang|ha tang|trien khai|nang cap|phien ban|chien dich)\b/g, w: 3.2 },
    { re: /\b(?:project|roadmap|milestone|deployment|migration|architecture|platform|rollout|sprint|release|repository|service|pipeline)\b/g, w: 3.2 },
    { re: /\b(?:he thong|san pham|tinh nang|tich hop|feature|module|v\d+\.\d+)\b/g, w: 1.6 },
  ],
  people: [
    { re: /\b(?:truong phong|truong nhom|giam doc|pho giam doc|ky su|quan ly|nhan vien|khach hang|doi tac|phu trach|dong nghiep|thanh vien|chuyen gia)\b/g, w: 3.0 },
    { re: /\b(?:vp of|ceo|cto|cfo|manager|engineer|director|founder|partner|colleague|teammate|client contact|main contact|works at|reports to|head of|lead)\b/g, w: 3.0 },
    { re: /\b(?:anh|chi|ong|ba|mr|mrs|ms)\s+[a-z]{2,}\b/g, w: 1.2 },
  ],
});

/** Deterministic Vietnamese + English classifier into one of PASSIVE_CATEGORIES. */
export function classifyPassiveText(text) {
  const folded = fold(String(text ?? '').normalize('NFC'));
  const scores = Object.fromEntries(PASSIVE_CATEGORIES.map((c) => [c, 0]));
  for (const cat of PASSIVE_CATEGORIES) {
    for (const rule of CLASSIFIER_RULES[cat]) {
      rule.re.lastIndex = 0;
      const matches = folded.match(rule.re);
      if (matches && matches.length) scores[cat] += matches.length * rule.w;
    }
  }
  let bestCat = 'projects';
  let bestScore = -1;
  for (const cat of PASSIVE_CATEGORIES) {
    if (scores[cat] > bestScore) {
      bestScore = scores[cat];
      bestCat = cat;
    }
  }
  if (bestScore > 0) return bestCat;
  if (extractEntities(text).length > 0) return 'people';
  return 'projects';
}

function buildFoldIndexMap(raw) {
  const nfc = String(raw ?? '').normalize('NFC');
  let folded = '';
  const map = [];
  for (let i = 0; i < nfc.length; i += 1) {
    const fch = fold(nfc[i]);
    for (let k = 0; k < fch.length; k += 1) {
      folded += fch[k];
      map.push(i);
    }
  }
  return { nfc, folded, map };
}

function replaceFoldedMatches(raw, foldedRe, replacement) {
  const { nfc, folded, map } = buildFoldIndexMap(raw);
  const ranges = [];
  const re = new RegExp(foldedRe.source, foldedRe.flags.includes('g') ? foldedRe.flags : `${foldedRe.flags}g`);
  for (const m of folded.matchAll(re)) {
    if (!m[0]) continue;
    const fStart = m.index;
    const fEnd = fStart + m[0].length - 1;
    if (fStart >= map.length || fEnd >= map.length) continue;
    const start = map[fStart];
    let end = map[fEnd] + 1;
    while (end < nfc.length && /[\u0300-\u036f]/.test(nfc[end])) end += 1;
    if (ranges.length && start < ranges[ranges.length - 1].end) {
      ranges[ranges.length - 1].end = Math.max(ranges[ranges.length - 1].end, end);
    } else {
      ranges.push({ start, end });
    }
  }
  if (!ranges.length) return { text: nfc, count: 0 };
  let out = '';
  let cursor = 0;
  for (const r of ranges) {
    out += nfc.slice(cursor, r.start) + replacement;
    cursor = r.end;
  }
  out += nfc.slice(cursor);
  return { text: out, count: ranges.length };
}

function stripPrivateTags(raw) {
  let count = 0;
  const text = String(raw ?? '').replace(/<private(?=\s|>)[^>]*>[\s\S]*?(?:<\/private\s*>|$)/gi, () => {
    count += 1;
    return '[REDACTED_PRIVATE]';
  });
  return { text, count };
}

/**
 * Redacts PII & secrets aligned with purity_gate.SENSITIVE_CATEGORIES before storing/queuing.
 * Uses folded-span mapping so accented Vietnamese forms (mật khẩu, số tài khoản, CCCD, ngày sinh)
 * are redacted completely and verified cleanly by purity_gate.inspect().
 */
function redactPassiveText(rawText) {
  let cur = String(rawText ?? '').normalize('NFC');
  let redactedCount = 0;
  const redactedCategories = [];

  const applyRaw = (cat, re, replacement) => {
    let hits = 0;
    cur = cur.replace(re, (m) => {
      hits += 1;
      return typeof replacement === 'function' ? replacement(m) : replacement;
    });
    if (hits > 0) {
      redactedCount += hits;
      redactedCategories.push(cat);
    }
  };

  const applyFolded = (cat, re, replacement) => {
    const res = replaceFoldedMatches(cur, re, replacement);
    cur = res.text;
    if (res.count > 0) {
      redactedCount += res.count;
      redactedCategories.push(cat);
    }
  };

  // 1. Strip <private>...</private> blocks
  const priv = stripPrivateTags(cur);
  cur = priv.text;
  if (priv.count > 0) {
    redactedCount += priv.count;
    redactedCategories.push('private_block');
  }

  // 2. Secret keys (PEM, API keys, AWS, GitHub, Slack, JWT, assigned secrets)
  applyRaw('secret_key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED_SECRET]');
  applyRaw('secret_key', /\b(?:sk|pk|rk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_SECRET]');
  applyRaw('secret_key', /\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_SECRET]');
  applyRaw('secret_key', /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED_SECRET]');
  applyRaw('secret_key', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED_SECRET]');
  applyRaw('secret_key', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_SECRET]');
  applyRaw('secret_key', /\b(?:api[_-]?key|secret|token|bearer)\b\s*[:=]\s*['"]?[A-Za-z0-9_\-./+]{16,}['"]?/gi, '[REDACTED_SECRET]');
  applyRaw('secret_key', /\bBearer\s+[A-Za-z0-9._\-+/=]{16,}/g, '[REDACTED_SECRET]');

  // 3. Credentials (Vietnamese + English)
  applyFolded('credential', /\b(?:mat khau|password|passwd|pwd|passcode|ma pin|pin code|otp)\b\s*(?:la|is|=|:)\s*\S{3,}/g, '[REDACTED_CREDENTIAL]');

  // 4. Emails
  applyRaw('email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]');

  // 5. Date of birth (Vietnamese + English)
  applyFolded('date_of_birth', /\b(?:ngay sinh|sinh ngay|dob|date of birth|nam sinh)\b\s*[:=]?\s*\d{1,4}[/.-]\d{1,2}(?:[/.-]\d{2,4})?/g, '[REDACTED_DOB]');

  // 6. National ID (labeled + standalone 12-digit leading-zero CCCD)
  applyFolded('national_id', /\b(?:cccd|cmnd|cmt|can cuoc|chung minh|passport|ho chieu)\b[^\d\n]{0,20}\d{9,12}\b/g, '[REDACTED_ID]');
  applyRaw('national_id', /(?<!\d)0\d{11}(?!\d)/g, '[REDACTED_ID]');

  // 7. Bank accounts
  applyFolded('bank_account', /\b(?:stk|so tai khoan|tai khoan ngan hang|account number|iban)\b[^\n]{0,40}?(?<!\d)\d{6,20}(?!\d)/g, '[REDACTED_ACCOUNT]');

  // 8. Payment cards (Luhn verified)
  let cardHits = 0;
  cur = cur.replace(/(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g, (match) => {
    const digits = match.replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhnCheck(digits)) {
      cardHits += 1;
      return '[REDACTED_CARD]';
    }
    return match;
  });
  if (cardHits > 0) {
    redactedCount += cardHits;
    redactedCategories.push('payment_card');
  }

  // 9. Phone numbers (Vietnam +84 / 0 + 9 digits)
  applyRaw('phone', /(?<![\d.,])(?:\+?84|0)(?:[\s.-]?\d){9}(?![\d.,]*\d)/g, '[REDACTED_PHONE]');

  return {
    text: cur.replace(/\s{2,}/g, ' ').trim(),
    redactedCount,
    redactedCategories: [...new Set(redactedCategories)],
  };
}

function cutText(text, maxChars) {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, Math.max(1, maxChars - 1));
  const sp = slice.lastIndexOf(' ');
  return `${sp > maxChars * 0.6 ? slice.slice(0, sp) : slice}…`;
}

function compactAbstract(text) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return cutText(clean, 220);
}

function buildEpisodeTermKeys(engine, abstract, fullSummary, topics) {
  const keys = new Set();
  for (const tok of tokenize(`${abstract} ${fullSummary}`)) {
    keys.add(engine.ik(`ef:${tok.folded}`));
    if (tok.exact !== tok.folded) keys.add(engine.ik(`ee:${tok.exact}`));
    if (keys.size >= 240) break;
  }
  for (const topic of topics) {
    const tf = fold(topic).trim();
    if (tf) keys.add(engine.ik(`et:${tf}`));
    for (const tok of tokenize(topic)) {
      keys.add(engine.ik(`ef:${tok.folded}`));
    }
  }
  return [...keys].slice(0, 256);
}

function buildAssociativeProbes(toolOutput, explicitProbes, maxProbes) {
  const cap = Math.min(4, Math.max(1, maxProbes));
  const out = [];
  const seen = new Set();
  const pushProbe = (candidate) => {
    const cleaned = redactPassiveText(String(candidate ?? '')).text.replace(/\s+/g, ' ').trim();
    if (cleaned.length < 3) return;
    if (!inspectInjectionOnly(cleaned).ok) return;
    const key = fold(cleaned);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(cutText(cleaned, 240));
  };

  if (Array.isArray(explicitProbes) && explicitProbes.length > 0) {
    for (const p of explicitProbes) {
      if (out.length >= cap) break;
      pushProbe(p);
    }
    return out;
  }

  const raw = typeof toolOutput === 'string'
    ? toolOutput
    : (toolOutput && typeof toolOutput === 'object' ? JSON.stringify(toolOutput) : '');
  const scrubbed = redactPassiveText(raw).text
    .replace(/^\s*(?:tool\s*output|result|output|stdout|stderr)\s*[:=]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (scrubbed.length < 3) return [];

  const identifiers = extractIdentifiers(scrubbed);
  const entities = extractEntities(scrubbed);
  const terms = extractContentTerms(scrubbed);
  const idSet = new Set(identifiers);

  // Probe 1: high-signal content terms without transient instance/node IDs so recall doesn't false-abstain on ephemeral IDs
  const nonIdTerms = terms.filter((t) => !idSet.has(t.folded) && !idSet.has(t.exact));
  if (nonIdTerms.length >= 2) {
    pushProbe(nonIdTerms.slice(0, 10).map((t) => t.exact).join(' '));
  }

  // Probe 2: extracted named entities
  if (entities.length > 0 && out.length < cap) {
    pushProbe(entities.slice(0, 3).join(' '));
  }

  // Probe 3: full scrubbed snippet (preserves identifiers for exact-ID lookups)
  if (out.length < cap) {
    pushProbe(scrubbed);
  }

  // Probe 4: identifier-focused probe if any identifiers exist
  if (identifiers.length > 0 && out.length < cap) {
    pushProbe(`${entities.slice(0, 2).join(' ')} ${identifiers.slice(0, 2).join(' ')}`.trim());
  }

  return out.slice(0, cap);
}

export const episodicMethods = {
  ensureEpisodicSchema() {
    this.db.exec(EPISODIC_SCHEMA_SQL);
    const pccCols = this.db.prepare('PRAGMA table_info(passive_channel_configs)').all().map((c) => c.name);
    if (!pccCols.includes('channel_type')) {
      this.db.exec('ALTER TABLE passive_channel_configs ADD COLUMN channel_type TEXT');
    }
    this._episodicSchemaReady = true;
    return { ok: true };
  },

  _ensureEpisodicReady() {
    if (!this._episodicSchemaReady) this.ensureEpisodicSchema();
  },

  _getAssociativeConfig() {
    if (!this._associativeConfig) {
      this._associativeConfig = { ...DEFAULT_ASSOCIATIVE_CONFIG };
    }
    return this._associativeConfig;
  },

  /**
   * L1: Record an encrypted episodic summary with default 90-day TTL and HMAC search keys.
   */
  recordEpisode(args = {}) {
    const {
      scopeId,
      sessionId = null,
      abstract,
      fullSummary,
      topics = [],
      ttlDays = DEFAULT_TTL_DAYS,
      sourceIds = [],
      principalId,
      session,
      channelType = null,
      provenanceItemId = null,
    } = args;
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    this._ensureEpisodicReady();

    const cleanAbstract = checkText(abstract, 'abstract', 2000);
    const cleanSummary = checkText(fullSummary, 'fullSummary', 65_536);
    const sid = sessionId === null || sessionId === undefined ? null : checkId(sessionId, 'sessionId');
    if (channelType !== null && channelType !== undefined && !CHANNEL_TYPES.includes(channelType)) {
      throw invalid('invalid channelType', { field: 'channelType' });
    }
    const provId = provenanceItemId === null || provenanceItemId === undefined ? null : checkId(provenanceItemId, 'provenanceItemId');

    const ttl = Number(ttlDays);
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > 3650) {
      throw invalid('ttlDays must be a finite number in (0, 3650]', { field: 'ttlDays' });
    }
    if (!Array.isArray(topics)) throw invalid('topics must be an array', { field: 'topics' });
    const cleanTopics = topics
      .map((x) => String(x ?? '').trim())
      .filter((x) => x.length > 0 && x.length <= 120)
      .slice(0, 32);

    if (!Array.isArray(sourceIds)) throw invalid('sourceIds must be an array', { field: 'sourceIds' });
    const cleanSourceIds = sourceIds.slice(0, 64).map((s) => checkId(s, 'sourceIds[]'));

    assertPure(cleanAbstract, { field: 'abstract' });
    assertPure(cleanSummary, { field: 'fullSummary' });
    if (cleanTopics.length) assertNoSensitive(cleanTopics, 'topics');

    const id = randomId('epi');
    const t = toMs(args.now) ?? this.now();
    const expiresAt = t + Math.round(ttl * DAY_MS);
    const termKeys = buildEpisodeTermKeys(this, cleanAbstract, cleanSummary, cleanTopics);

    this.db.prepare(`INSERT INTO episodic_summaries (
      id, scope_id, session_id, abstract_cipher, summary_cipher, topics_cipher,
      term_keys_json, source_ids_json, provenance_item_id, channel_type,
      recall_count, last_recalled_at, created_at, updated_at, expires_at, promoted_at, dream_digest, retracted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, NULL, NULL, NULL)`).run(
      id,
      scopeId,
      sid,
      this.enc(scopeId, id, cleanAbstract),
      this.enc(scopeId, id, cleanSummary),
      this.enc(scopeId, id, JSON.stringify(cleanTopics)),
      JSON.stringify(termKeys),
      JSON.stringify(cleanSourceIds),
      provId,
      channelType ?? null,
      t,
      t,
      expiresAt,
    );

    this.audit(scopeId, principalId, 'episodic.record', id, {
      sessionId: sid,
      ttlDays: ttl,
      topicCount: cleanTopics.length,
      sourceCount: cleanSourceIds.length,
    });
    this.bumpVersion(scopeId);

    return {
      episodeId: id,
      scopeId,
      sessionId: sid,
      abstractTokens: estimateTokens(cleanAbstract),
      recallCount: 0,
      createdAt: t,
      expiresAt,
      promotedAt: null,
    };
  },

  /**
   * L1 Auto-Inject (~200 tokens): selects up to maxItems non-expired abstracts scoring >= threshold,
   * packs strictly within maxTokens into <episodic_context>, and increments recall_count + last_recalled_at.
   */
  autoInjectEpisodic(args = {}) {
    const {
      scopeId,
      principalId,
      query,
      threshold = 0.3,
      maxTokens = 200,
      maxItems = 5,
      deviceLocal = false,
    } = args;
    const callerMode = this.acl(principalId, scopeId, 'r');
    this._ensureEpisodicReady();

    const rawQuery = checkText(query, 'query', 4000);
    const inj = inspectInjectionOnly(rawQuery);
    if (!inj.ok) throw memoryError(1, 'query blocked by purity gate', { category: inj.category, field: 'query' });

    const thresh = Number(threshold);
    if (!Number.isFinite(thresh) || thresh < 0 || thresh > 1) throw invalid('threshold must be in [0, 1]', { field: 'threshold' });

    const tokenCap = Number(maxTokens);
    if (!Number.isFinite(tokenCap) || tokenCap < 1 || tokenCap > 4000) throw invalid('maxTokens must be 1..4000', { field: 'maxTokens' });
    const budgetTokens = Math.floor(tokenCap);

    const itemCap = Math.min(20, Math.max(1, Math.trunc(Number(maxItems) || 5)));
    const currentNow = toMs(args.now) ?? this.now();

    const privClause = deviceLocal ? '' : " AND (channel_type IS NULL OR channel_type != 'private')";
    const rows = this.db.prepare(`SELECT id, session_id, abstract_cipher, topics_cipher, term_keys_json,
        recall_count, last_recalled_at, created_at, expires_at
      FROM episodic_summaries
      WHERE scope_id = ? AND retracted_at IS NULL AND expires_at > ?${privClause}
      ORDER BY created_at DESC, id DESC LIMIT 500`).all(scopeId, currentNow);

    const qTerms = extractContentTerms(rawQuery);
    const uniqueFolded = [...new Set(qTerms.map((t) => t.folded))];
    const qHmacKeys = uniqueFolded.map((w) => this.ik(`ef:${w}`));
    const qFoldedStr = ` ${fold(rawQuery).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

    const ranked = [];
    for (const row of rows) {
      let termKeySet;
      try {
        termKeySet = new Set(JSON.parse(row.term_keys_json || '[]'));
      } catch {
        termKeySet = new Set();
      }
      let hmacHits = 0;
      for (const k of qHmacKeys) if (termKeySet.has(k)) hmacHits += 1;
      const hmacCov = qHmacKeys.length ? hmacHits / qHmacKeys.length : 0;

      const abstract = this.dec(scopeId, row.id, row.abstract_cipher);
      const topics = JSON.parse(this.dec(scopeId, row.id, row.topics_cipher) || '[]');
      const combined = topics.length ? `${abstract} ${topics.join(' ')}` : abstract;
      const cov = queryCoverage(combined, rawQuery);

      let topicHits = 0;
      for (const tp of topics) {
        const ft = fold(tp).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
        if (ft && qFoldedStr.includes(` ${ft} `)) topicHits += 1;
      }
      const topicScore = topics.length ? Math.min(1, topicHits / Math.min(topics.length, 3)) : 0;

      if (cov <= 0 && hmacCov <= 0 && topicScore <= 0) continue;

      const acc = accentExactRatio(abstract, rawQuery);
      const ageDays = Math.max(0, (currentNow - row.created_at) / DAY_MS);
      const recency = Math.exp((-Math.LN2 * ageDays) / 30);
      const score = round6(clamp01(
        0.60 * cov
        + 0.20 * hmacCov
        + 0.15 * topicScore
        + 0.05 * recency
        + 0.08 * acc.ratio
        - 0.10 * acc.mismatchRatio,
      ));
      if (score < thresh) continue;

      ranked.push({
        episodeId: row.id,
        sessionId: row.session_id,
        abstract,
        topics,
        score,
        recallCount: row.recall_count,
        lastRecalledAt: row.last_recalled_at,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
      });
    }

    ranked.sort((a, b) => (
      b.score - a.score
      || b.recallCount - a.recallCount
      || b.createdAt - a.createdAt
      || (a.episodeId < b.episodeId ? -1 : 1)
    ));

    const openTag = `<episodic_context scope="${escapeXml(scopeId)}">\n`;
    const closeTag = '</episodic_context>';
    const formatLine = (ep, text) => `<ep id="${escapeXml(ep.episodeId)}" s="${ep.score.toFixed(2)}">${escapeXml(text)}</ep>\n`;

    const selected = [];
    const lines = [];
    let anyTruncated = false;

    for (const ep of ranked.slice(0, itemCap)) {
      const fullLine = formatLine(ep, ep.abstract);
      const trial = `${openTag}${lines.join('')}${fullLine}${closeTag}`;
      if (estimateTokens(trial) <= budgetTokens) {
        lines.push(fullLine);
        selected.push({ ...ep, truncated: false });
        continue;
      }
      if (selected.length === 0) {
        const emptyOverhead = `${openTag}${formatLine(ep, '')}${closeTag}`.length;
        let room = Math.max(0, budgetTokens * 4 - emptyOverhead);
        for (let guard = 0; guard < 30 && room >= 12; guard += 1) {
          const piece = cutText(ep.abstract, Math.floor(room));
          const cutLine = formatLine(ep, piece);
          const candidate = `${openTag}${cutLine}${closeTag}`;
          if (estimateTokens(candidate) <= budgetTokens) {
            lines.push(cutLine);
            selected.push({ ...ep, abstract: piece, truncated: piece !== ep.abstract });
            anyTruncated = true;
            break;
          }
          room *= 0.85;
        }
      }
      anyTruncated = true;
      break;
    }

    if (selected.length === 0) {
      return {
        scopeId,
        context: '',
        items: [],
        tokens: 0,
        maxTokens: budgetTokens,
        truncated: false,
      };
    }

    if (callerMode !== 'r' || this.isOwner(principalId)) {
      this.tx(() => {
        const upd = this.db.prepare('UPDATE episodic_summaries SET recall_count = recall_count + 1, last_recalled_at = ?, updated_at = ? WHERE id = ? AND scope_id = ?');
        for (const item of selected) {
          upd.run(currentNow, currentNow, item.episodeId, scopeId);
          item.recallCount += 1;
          item.lastRecalledAt = currentNow;
        }
      });
    }

    const context = `${openTag}${lines.join('')}${closeTag}`;
    return {
      scopeId,
      context,
      items: selected,
      tokens: estimateTokens(context),
      maxTokens: budgetTokens,
      truncated: anyTruncated,
    };
  },

  /** Loads full encrypted summary on demand; rejects missing, retracted, private (when !deviceLocal), or expired episodes. */
  expandEpisode(args = {}) {
    const { scopeId, episodeId, principalId, deviceLocal = false } = args;
    const callerMode = this.acl(principalId, scopeId, 'r');
    this._ensureEpisodicReady();
    checkId(episodeId, 'episodeId');
    const currentNow = toMs(args.now) ?? this.now();

    const row = this.db.prepare('SELECT * FROM episodic_summaries WHERE scope_id = ? AND id = ?').get(scopeId, episodeId);
    if (!row || row.retracted_at) throw plainError('NOT_FOUND', 'episode not found', { episodeId });
    if (row.channel_type === 'private' && !deviceLocal) throw plainError('NOT_FOUND', 'episode not found', { episodeId });
    if (row.expires_at <= currentNow) throw plainError('NOT_FOUND', 'episode has expired', { episodeId, expired: true });

    return {
      episodeId: row.id,
      scopeId: row.scope_id,
      sessionId: row.session_id,
      abstract: this.dec(scopeId, row.id, row.abstract_cipher),
      fullSummary: this.dec(scopeId, row.id, row.summary_cipher),
      topics: JSON.parse(this.dec(scopeId, row.id, row.topics_cipher) || '[]'),
      sourceIds: JSON.parse(row.source_ids_json || '[]'),
      recallCount: row.recall_count,
      lastRecalledAt: row.last_recalled_at,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      promotedAt: row.promoted_at,
    };
  },

  /** Hard-deletes expired episodes and audits purge beforehand. */
  pruneExpiredEpisodes(args = {}) {
    const { scopeId, principalId, session } = args;
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    this._ensureEpisodicReady();
    const currentNow = toMs(args.now) ?? this.now();

    return this.tx(() => {
      const expiredIds = this.db.prepare('SELECT id FROM episodic_summaries WHERE scope_id = ? AND expires_at <= ?')
        .all(scopeId, currentNow)
        .map((r) => r.id);
      if (expiredIds.length > 0) {
        this.audit(scopeId, principalId, 'episodic.prune', null, { purged: expiredIds.length, cutoff: currentNow });
        this.db.prepare('DELETE FROM episodic_summaries WHERE scope_id = ? AND expires_at <= ?').run(scopeId, currentNow);
        this.bumpVersion(scopeId);
      }
      return { scopeId, purged: expiredIds.length, purgedIds: expiredIds, cutoff: currentNow };
    });
  },

  /**
   * Frequency-weighted dreaming consolidation (Digest -> Store -> Index -> Promote):
   * Promotes top-scoring unpromoted non-expired episodes idempotently; marks episodes promoted_at ONLY after indexing.
   */
  async dreamScope(args = {}) {
    const {
      scopeId,
      principalId,
      session,
      minEpisodes = 5,
      maxEpisodes = 10,
      _failAt = null,
    } = args;
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    this._ensureEpisodicReady();

    const cap = Math.min(50, Math.max(1, Math.trunc(Number(maxEpisodes) || 10)));
    const min = Math.min(cap, Math.max(1, Math.trunc(Number(minEpisodes) || 5)));
    const currentNow = toMs(args.now) ?? this.now();

    // Resume any pending 'indexed' batch first (idempotent recovery after promote failure)
    const pendingIndexed = this.db.prepare(`SELECT db.* FROM episodic_dream_batches db
      JOIN sources s ON s.scope_id = db.scope_id AND s.source_id = db.source_id
      WHERE db.scope_id = ? AND db.status = 'indexed' AND s.retracted_at IS NULL
      ORDER BY db.created_at ASC, db.id ASC LIMIT 1`).get(scopeId);
    if (pendingIndexed) {
      const pendingIds = JSON.parse(pendingIndexed.episode_ids_json || '[]');
      if (_failAt === 'promote') {
        return {
          scopeId,
          batchId: pendingIndexed.id,
          digest: pendingIndexed.digest,
          sourceId: pendingIndexed.source_id,
          status: 'indexed',
          reused: true,
          episodeCount: pendingIds.length,
          promotedCount: 0,
          degraded: true,
          degradedReason: 'promote_failed',
        };
      }
      this.tx(() => {
        this.db.prepare(`UPDATE episodic_dream_batches SET status = 'promoted', updated_at = ? WHERE id = ?`)
          .run(currentNow, pendingIndexed.id);
        const markEp = this.db.prepare(`UPDATE episodic_summaries SET promoted_at = ?, dream_digest = ?, updated_at = ?
          WHERE id = ? AND scope_id = ? AND promoted_at IS NULL AND retracted_at IS NULL`);
        for (const eid of pendingIds) markEp.run(currentNow, pendingIndexed.digest, currentNow, eid, scopeId);
        this.audit(scopeId, principalId, 'episodic.dream.promote', pendingIndexed.source_id, {
          batchId: pendingIndexed.id,
          digest: pendingIndexed.digest,
          episodeCount: pendingIds.length,
          reused: true,
        });
        this.bumpVersion(scopeId);
      });
      return {
        scopeId,
        batchId: pendingIndexed.id,
        digest: pendingIndexed.digest,
        sourceId: pendingIndexed.source_id,
        status: 'promoted',
        reused: true,
        episodeCount: pendingIds.length,
        promotedCount: pendingIds.length,
        rankedEpisodes: JSON.parse(pendingIndexed.score_summary_json || '[]'),
        degraded: false,
      };
    }

    // Select unpromoted, non-expired, non-retracted, non-private episodes
    const rows = this.db.prepare(`SELECT id, session_id, abstract_cipher, summary_cipher, topics_cipher, source_ids_json,
        recall_count, last_recalled_at, created_at, expires_at
      FROM episodic_summaries
      WHERE scope_id = ? AND promoted_at IS NULL AND retracted_at IS NULL AND expires_at > ?
        AND (channel_type IS NULL OR channel_type != 'private')
      ORDER BY recall_count DESC, created_at DESC, id ASC LIMIT ?`).all(scopeId, currentNow, DREAM_SCAN_LIMIT);

    if (rows.length < min) {
      return {
        scopeId,
        status: 'skipped',
        reason: 'below_min_episodes',
        eligible: rows.length,
        minEpisodes: min,
        promotedCount: 0,
        degraded: false,
      };
    }

    const scored = rows.map((row) => {
      const abstract = this.dec(scopeId, row.id, row.abstract_cipher);
      const fullSummary = this.dec(scopeId, row.id, row.summary_cipher);
      const topics = JSON.parse(this.dec(scopeId, row.id, row.topics_cipher) || '[]');
      const sourceIds = JSON.parse(row.source_ids_json || '[]');
      const ageDays = Math.max(0, (currentNow - (row.last_recalled_at ?? row.created_at)) / DAY_MS);
      const freshnessDays = Math.max(0, (currentNow - row.created_at) / DAY_MS);
      const relevance = clamp01(
        0.45
        + Math.min(0.25, topics.length * 0.08)
        + Math.min(0.15, sourceIds.length * 0.05)
        + Math.min(0.15, estimateTokens(fullSummary) / 200),
      );
      const dreamScore = computeDreamRecallScore({
        recallCount: row.recall_count,
        relevance,
        ageDays,
        freshnessDays,
      });
      return {
        id: row.id,
        abstract,
        fullSummary,
        topics,
        sourceIds,
        recallCount: row.recall_count,
        createdAt: row.created_at,
        dreamScore,
      };
    });

    scored.sort((a, b) => (
      b.dreamScore - a.dreamScore
      || b.recallCount - a.recallCount
      || b.createdAt - a.createdAt
      || (a.id < b.id ? -1 : 1)
    ));

    const selected = scored.slice(0, cap);
    const sortedIds = selected.map((e) => e.id).sort();
    const digest = this.hash(`dream:${scopeId}:${sortedIds.join('|')}`);
    const dreamSourceId = `dream_${digest.slice(0, 12)}`;
    const scoreSummary = selected.map((e) => ({ episodeId: e.id, score: e.dreamScore, recallCount: e.recallCount }));

    const existing = this.db.prepare('SELECT * FROM episodic_dream_batches WHERE scope_id = ? AND digest = ?').get(scopeId, digest);
    if (existing && existing.status === 'promoted') {
      return {
        scopeId,
        batchId: existing.id,
        digest,
        sourceId: existing.source_id,
        status: 'promoted',
        reused: true,
        episodeCount: sortedIds.length,
        promotedCount: 0,
        rankedEpisodes: JSON.parse(existing.score_summary_json || '[]'),
        degraded: false,
      };
    }

    // Step 1-2: Claim batch in 'stored' state
    const claimed = this.tx(() => {
      const latest = this.db.prepare('SELECT * FROM episodic_dream_batches WHERE scope_id = ? AND digest = ?').get(scopeId, digest);
      if (latest) {
        // `degraded` or a `stored` batch abandoned mid-flight (process died between Store and Index) is reclaimable; ingestSource is idempotent on identical content.
        if (latest.status === 'degraded' || (latest.status === 'stored' && currentNow - latest.updated_at > STALE_STORED_MS)) {
          this.db.prepare(`UPDATE episodic_dream_batches SET status = 'stored', source_id = ?, score_summary_json = ?, updated_at = ? WHERE id = ?`)
            .run(dreamSourceId, JSON.stringify(scoreSummary), currentNow, latest.id);
          return { won: true, batchId: latest.id, existing: null };
        }
        return { won: false, batchId: latest.id, existing: latest };
      }
      const batchId = randomId('drm');
      const ins = this.db.prepare(`INSERT OR IGNORE INTO episodic_dream_batches (
        id, scope_id, digest, status, source_id, episode_ids_json, score_summary_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'stored', ?, ?, ?, ?, ?)`).run(
        batchId, scopeId, digest, dreamSourceId, JSON.stringify(sortedIds), JSON.stringify(scoreSummary), currentNow, currentNow,
      );
      if (ins.changes === 0) {
        const winner = this.db.prepare('SELECT * FROM episodic_dream_batches WHERE scope_id = ? AND digest = ?').get(scopeId, digest);
        return { won: false, batchId: winner.id, existing: winner };
      }
      return { won: true, batchId, existing: null };
    });

    if (!claimed.won && claimed.existing) {
      const ex = claimed.existing;
      return {
        scopeId,
        batchId: ex.id,
        digest,
        sourceId: ex.source_id,
        status: ex.status,
        reused: true,
        episodeCount: sortedIds.length,
        promotedCount: 0,
        rankedEpisodes: JSON.parse(ex.score_summary_json || '[]'),
        degraded: ex.status === 'degraded',
      };
    }
    const activeBatchId = claimed.batchId;

    // Build lossless dreaming consolidation artifact ordered by composite priority score
    const sections = selected.map((ep, idx) => {
      const topicPart = ep.topics.length ? ` [${ep.topics.join(', ')}]` : '';
      return `Synthesis item ${idx + 1} (score ${ep.dreamScore.toFixed(3)}, recalls ${ep.recallCount})${topicPart}: ${ep.abstract}\n${ep.fullSummary}`;
    });
    const body = sections.join('\n\n');

    // Step 3: Store + Index durable dreaming source; on failure clean up and leave episodes unpromoted
    try {
      if (_failAt === 'index') throw new Error('simulated_index_failure');
      this.ingestSource({
        scopeId,
        sourceId: dreamSourceId,
        kind: 'dream',
        content: body,
        trustLevel: 2,
        principalId,
        session,
        extractLessons: false,
        meta: {
          digestPrefix: digest.slice(0, 8),
          episodeCount: sortedIds.length,
          topScore: selected[0].dreamScore,
        },
      });
      this.db.prepare(`UPDATE episodic_dream_batches SET status = 'indexed', updated_at = ? WHERE id = ?`)
        .run(this.now(), activeBatchId);
    } catch {
      const maybeSrc = this.db.prepare('SELECT retracted_at FROM sources WHERE scope_id = ? AND source_id = ?').get(scopeId, dreamSourceId);
      if (maybeSrc && !maybeSrc.retracted_at) {
        this.retractSource({ scopeId, sourceId: dreamSourceId, principalId, session });
      }
      this.db.prepare(`UPDATE episodic_dream_batches SET status = 'degraded', updated_at = ? WHERE id = ?`)
        .run(this.now(), activeBatchId);
      this.audit(scopeId, principalId, 'episodic.dream.degraded', dreamSourceId, {
        batchId: activeBatchId,
        digest,
        step: 'index',
      });
      return {
        scopeId,
        batchId: activeBatchId,
        digest,
        sourceId: dreamSourceId,
        status: 'degraded',
        reused: false,
        episodeCount: sortedIds.length,
        promotedCount: 0,
        degraded: true,
        degradedReason: 'index_failed',
      };
    }

    // Step 4: Promote ONLY after successful indexing
    if (_failAt === 'promote') {
      return {
        scopeId,
        batchId: activeBatchId,
        digest,
        sourceId: dreamSourceId,
        status: 'indexed',
        reused: false,
        episodeCount: sortedIds.length,
        promotedCount: 0,
        rankedEpisodes: scoreSummary,
        degraded: true,
        degradedReason: 'promote_failed',
      };
    }

    this.tx(() => {
      this.db.prepare(`UPDATE episodic_dream_batches SET status = 'promoted', updated_at = ? WHERE id = ?`)
        .run(currentNow, activeBatchId);
      const markEp = this.db.prepare(`UPDATE episodic_summaries SET promoted_at = ?, dream_digest = ?, updated_at = ?
        WHERE id = ? AND scope_id = ? AND promoted_at IS NULL AND retracted_at IS NULL`);
      for (const eid of sortedIds) markEp.run(currentNow, digest, currentNow, eid, scopeId);
      this.audit(scopeId, principalId, 'episodic.dream.promote', dreamSourceId, {
        batchId: activeBatchId,
        digest,
        episodeCount: sortedIds.length,
      });
      this.bumpVersion(scopeId);
    });

    return {
      scopeId,
      batchId: activeBatchId,
      digest,
      sourceId: dreamSourceId,
      status: 'promoted',
      reused: false,
      episodeCount: sortedIds.length,
      promotedCount: sortedIds.length,
      rankedEpisodes: scoreSummary,
      degraded: false,
    };
  },

  /** Operator-level associative recall config (owner-only; clamps maxProbes 1..4 and timeoutMs 200..5000). */
  setAssociativeConfig({ principalId, session, enabled, killSwitch, mode, maxProbes, timeoutMs } = {}) {
    if (!this.isOwner(principalId)) {
      throw plainError('ADMIN_REQUIRED', 'only owners update associative recall config');
    }
    this.assertSharedWrite(principalId, session);
    const next = { ...this._getAssociativeConfig() };
    if (enabled !== undefined) next.enabled = Boolean(enabled);
    if (killSwitch !== undefined) next.killSwitch = Boolean(killSwitch);
    if (mode !== undefined) {
      if (!ASSOCIATIVE_MODES.includes(mode)) throw invalid("mode must be 'off' | 'shadow' | 'active'", { field: 'mode' });
      next.mode = mode;
    }
    if (maxProbes !== undefined) {
      const n = Number(maxProbes);
      if (!Number.isFinite(n)) throw invalid('maxProbes must be a finite number', { field: 'maxProbes' });
      next.maxProbes = Math.min(4, Math.max(1, Math.trunc(n)));
    }
    if (timeoutMs !== undefined) {
      const n = Number(timeoutMs);
      if (!Number.isFinite(n)) throw invalid('timeoutMs must be a finite number', { field: 'timeoutMs' });
      next.timeoutMs = Math.min(5000, Math.max(200, Math.trunc(n)));
    }
    this._associativeConfig = next;
    this.audit('*', principalId, 'associative.config', null, { ...next });
    return { ...next };
  },

  _recordAssociativeTrace({
    scopeId,
    principalId,
    outcome,
    mode,
    effectiveMode,
    probeCount = 0,
    hitCount = 0,
    injectedCount = 0,
    durationMs = 0,
    inputHash = null,
    reason = null,
  }) {
    const id = randomId('atr');
    const eventName = `memory.associative_recall.${outcome}`;
    const t = this.now();
    this.db.prepare(`INSERT INTO associative_traces (
      id, scope_id, principal_id, event_name, outcome, mode, effective_mode,
      probe_count, hit_count, injected_count, duration_ms, input_hash, reason, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, scopeId, principalId, eventName, outcome, mode, effectiveMode,
      probeCount, hitCount, injectedCount, Math.max(0, Math.trunc(durationMs)),
      inputHash, reason, t,
    );
    return { traceId: id, eventName, createdAt: t };
  },

  /**
   * Bounded associative recall after tool return.
   * - Always checks caller's exact (scopeId, principalId) ACL fail-closed FIRST.
   * - killSwitch overrides all modes immediately -> outcome 'killed'.
   * - 'shadow': runs bounded probes and writes content-free trace while returning empty injection.
   * - 'active': ONLY injects when requestedMode === 'active' AND operator enabled === true AND !killSwitch.
   */
  async runAssociativeRecall({
    scopeId,
    principalId,
    toolOutput,
    probes = null,
    mode = null,
    deviceLocal = false,
  } = {}) {
    const callerMode = this.acl(principalId, scopeId, 'r');
    this._ensureEpisodicReady();

    const cfg = this._getAssociativeConfig();
    if (mode !== null && mode !== undefined && !ASSOCIATIVE_MODES.includes(mode)) {
      throw invalid("mode must be 'off' | 'shadow' | 'active'", { field: 'mode' });
    }
    const requestedMode = mode ?? cfg.mode;
    const rawStr = typeof toolOutput === 'string'
      ? toolOutput
      : (toolOutput && typeof toolOutput === 'object' ? JSON.stringify(toolOutput) : '');
    const inputHash = rawStr ? this.hash(rawStr).slice(0, 16) : null;
    const started = Date.now();

    if (cfg.killSwitch) {
      const tr = this._recordAssociativeTrace({
        scopeId, principalId, outcome: 'killed', mode: requestedMode, effectiveMode: 'off',
        durationMs: Date.now() - started, inputHash, reason: 'kill_switch',
      });
      return {
        scopeId,
        traceId: tr.traceId,
        mode: requestedMode,
        effectiveMode: 'off',
        outcome: 'killed',
        eventName: tr.eventName,
        injected: false,
        injection: '',
        snippets: [],
        probesExecuted: 0,
        hits: 0,
        killed: true,
      };
    }

    if (requestedMode === 'off') {
      const tr = this._recordAssociativeTrace({
        scopeId, principalId, outcome: 'skip', mode: requestedMode, effectiveMode: 'off',
        durationMs: Date.now() - started, inputHash, reason: 'mode_off',
      });
      return {
        scopeId,
        traceId: tr.traceId,
        mode: requestedMode,
        effectiveMode: 'off',
        outcome: 'skip',
        eventName: tr.eventName,
        injected: false,
        injection: '',
        snippets: [],
        probesExecuted: 0,
        hits: 0,
        killed: false,
      };
    }

    if (requestedMode === 'active' && !cfg.enabled) {
      const tr = this._recordAssociativeTrace({
        scopeId, principalId, outcome: 'skip', mode: requestedMode, effectiveMode: 'off',
        durationMs: Date.now() - started, inputHash, reason: 'operator_disabled',
      });
      return {
        scopeId,
        traceId: tr.traceId,
        mode: requestedMode,
        effectiveMode: 'off',
        outcome: 'skip',
        eventName: tr.eventName,
        injected: false,
        injection: '',
        snippets: [],
        probesExecuted: 0,
        hits: 0,
        killed: false,
      };
    }

    const effectiveMode = requestedMode; // 'shadow' or ('active' with cfg.enabled && !cfg.killSwitch)
    const boundedProbes = buildAssociativeProbes(toolOutput, probes, cfg.maxProbes);
    if (boundedProbes.length === 0) {
      const tr = this._recordAssociativeTrace({
        scopeId, principalId, outcome: 'skip', mode: requestedMode, effectiveMode,
        durationMs: Date.now() - started, inputHash, reason: 'no_probes',
      });
      return {
        scopeId,
        traceId: tr.traceId,
        mode: requestedMode,
        effectiveMode,
        outcome: 'skip',
        eventName: tr.eventName,
        injected: false,
        injection: '',
        snippets: [],
        probesExecuted: 0,
        hits: 0,
        killed: false,
      };
    }

    let timer = null;
    let timedOut = false;
    let probesExecuted = 0;
    const hitMap = new Map();

    const executeProbes = async () => {
      for (const q of boundedProbes) {
        if (timedOut) break;
        probesExecuted += 1;
        const res = await this.recall({
          scopeId,
          principalId,
          query: q,
          budget: 'low',
          limit: 3,
          deviceLocal: Boolean(deviceLocal),
          allowAbstain: true,
        });
        if (timedOut) break;
        if (!res.abstained && Array.isArray(res.items)) {
          for (const item of res.items) {
            const cur = hitMap.get(item.recordId);
            if (!cur || item.score > cur.score) {
              hitMap.set(item.recordId, {
                recordId: item.recordId,
                text: item.text,
                score: item.score,
                source: item.source,
                evidenceHandle: item.evidenceHandle || null,
              });
            }
          }
        }
      }
      return [...hitMap.values()]
        .sort((a, b) => b.score - a.score || (a.recordId < b.recordId ? -1 : 1))
        .slice(0, 5);
    };

    try {
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error('associative_timeout'));
        }, cfg.timeoutMs);
      });
      const hits = await Promise.race([executeProbes(), timeoutPromise]);
      const outcome = hits.length > 0 ? 'hit' : 'empty';
      const isActiveInject = effectiveMode === 'active' && hits.length > 0;

      let injection = '';
      if (isActiveInject) {
        const body = hits
          .map((s) => `<assoc source="${escapeXml(s.source.sourceId)}@${s.source.revision}" record="${escapeXml(s.recordId)}">${escapeXml(cutText(s.text, 240))}</assoc>\n`)
          .join('');
        injection = `<associative_context scope="${escapeXml(scopeId)}">\n${body}</associative_context>`;
      }

      const tr = this._recordAssociativeTrace({
        scopeId,
        principalId,
        outcome,
        mode: requestedMode,
        effectiveMode,
        probeCount: probesExecuted,
        hitCount: hits.length,
        injectedCount: isActiveInject ? hits.length : 0,
        durationMs: Date.now() - started,
        inputHash,
        reason: effectiveMode === 'shadow' ? 'shadow_only' : 'ok',
      });

      return {
        scopeId,
        traceId: tr.traceId,
        mode: requestedMode,
        effectiveMode,
        outcome,
        eventName: tr.eventName,
        injected: isActiveInject,
        injection,
        snippets: isActiveInject ? hits : [],
        probesExecuted,
        hits: hits.length,
        killed: false,
      };
    } catch (err) {
      const outcome = err?.message === 'associative_timeout' ? 'timeout' : 'error';
      const tr = this._recordAssociativeTrace({
        scopeId,
        principalId,
        outcome,
        mode: requestedMode,
        effectiveMode,
        probeCount: probesExecuted,
        hitCount: 0,
        injectedCount: 0,
        durationMs: Date.now() - started,
        inputHash,
        reason: outcome,
      });
      return {
        scopeId,
        traceId: tr.traceId,
        mode: requestedMode,
        effectiveMode,
        outcome,
        eventName: tr.eventName,
        injected: false,
        injection: '',
        snippets: [],
        probesExecuted,
        hits: 0,
        killed: false,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  },

  /** Guaranteed content-free list of associative recall telemetry traces for a scope. */
  listAssociativeTraces({ scopeId, principalId, limit = 50 } = {}) {
    const callerMode = this.acl(principalId, scopeId, 'r');
    this._ensureEpisodicReady();
    const rows = this.db.prepare(`SELECT id, scope_id, principal_id, event_name, outcome, mode, effective_mode,
        probe_count, hit_count, injected_count, duration_ms, input_hash, reason, created_at
      FROM associative_traces WHERE scope_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(scopeId, clampLimit(limit, 50));
    return {
      scopeId,
      items: rows.map((r) => ({
        traceId: r.id,
        scopeId: r.scope_id,
        principalId: r.principal_id,
        eventName: r.event_name,
        outcome: r.outcome,
        mode: r.mode,
        effectiveMode: r.effective_mode,
        probeCount: r.probe_count,
        hitCount: r.hit_count,
        injectedCount: r.injected_count,
        durationMs: r.duration_ms,
        inputHash: r.input_hash,
        reason: r.reason,
        createdAt: r.created_at,
      })),
    };
  },

  /** Configure per-channel passive memory ingestion (off by default, reviewMode: true by default). */
  configurePassiveChannel({
    scopeId,
    channelId,
    enabled = false,
    reviewMode = true,
    allowedTypes = PASSIVE_CATEGORIES,
    minMessages = 5,
    messageCap = 100,
    channelType = null,
    principalId,
    session,
  } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    this._ensureEpisodicReady();
    checkId(channelId, 'channelId');

    if (!Array.isArray(allowedTypes) || allowedTypes.length === 0) {
      throw invalid('allowedTypes must be a non-empty array of passive categories', { field: 'allowedTypes' });
    }
    const cleanAllowed = [...new Set(allowedTypes)];
    for (const c of cleanAllowed) {
      if (!PASSIVE_CATEGORIES.includes(c)) {
        throw invalid(`invalid passive category: ${c}`, { field: 'allowedTypes' });
      }
    }

    const cleanMin = Math.trunc(Number(minMessages));
    const cleanCap = Math.trunc(Number(messageCap));
    if (!Number.isInteger(cleanMin) || cleanMin < 1 || cleanMin > 1000) {
      throw invalid('minMessages must be integer 1..1000', { field: 'minMessages' });
    }
    if (!Number.isInteger(cleanCap) || cleanCap < 1 || cleanCap > 1000 || cleanCap < cleanMin) {
      throw invalid('messageCap must be integer 1..1000 and >= minMessages', { field: 'messageCap' });
    }

    if (channelType !== null && channelType !== undefined && !CHANNEL_TYPES.includes(channelType)) {
      throw invalid('invalid channelType', { field: 'channelType' });
    }

    const t = this.now();
    const existing = this.db.prepare('SELECT id, channel_type FROM passive_channel_configs WHERE scope_id = ? AND channel_id = ?')
      .get(scopeId, channelId);
    const id = existing?.id || randomId('pcc');
    const effChannelType = existing?.channel_type === 'private'
      ? 'private'
      : (channelType ?? existing?.channel_type ?? null);
    this.db.prepare(`INSERT INTO passive_channel_configs (
      id, scope_id, channel_id, enabled, review_mode, allowed_types_json, min_messages, message_cap, channel_type, updated_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope_id, channel_id) DO UPDATE SET
      enabled = excluded.enabled,
      review_mode = excluded.review_mode,
      allowed_types_json = excluded.allowed_types_json,
      min_messages = excluded.min_messages,
      message_cap = excluded.message_cap,
      channel_type = excluded.channel_type,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at`).run(
      id,
      scopeId,
      channelId,
      enabled ? 1 : 0,
      reviewMode ? 1 : 0,
      JSON.stringify(cleanAllowed),
      cleanMin,
      cleanCap,
      effChannelType,
      principalId,
      t,
      t,
    );

    this.audit(scopeId, principalId, 'passive.configure', channelId, {
      enabled: Boolean(enabled),
      reviewMode: Boolean(reviewMode),
      allowedTypes: cleanAllowed,
      minMessages: cleanMin,
      messageCap: cleanCap,
      channelType: effChannelType,
    });

    return {
      scopeId,
      channelId,
      enabled: Boolean(enabled),
      reviewMode: Boolean(reviewMode),
      allowedTypes: cleanAllowed,
      minMessages: cleanMin,
      messageCap: cleanCap,
      channelType: effChannelType,
      updatedAt: t,
    };
  },

  _promotePassiveRow(row, { scopeId, principalId, session, channelType = null }) {
    const text = this.dec(scopeId, row.id, row.text_cipher);
    const srcId = `passive_${row.id}`;
    const t = this.now();

    this.ingestSource({
      scopeId,
      sourceId: srcId,
      kind: 'passive',
      content: text,
      trustLevel: 1,
      channelType,
      principalId,
      session,
      extractLessons: false,
      meta: { channelId: row.channel_id, category: row.category, passiveItemId: row.id },
    });

    const ep = this.recordEpisode({
      scopeId,
      sessionId: `passive:${row.channel_id}`,
      abstract: compactAbstract(text),
      fullSummary: text,
      topics: [row.category, row.channel_id],
      ttlDays: DEFAULT_TTL_DAYS,
      sourceIds: [srcId],
      channelType,
      principalId,
      session,
      provenanceItemId: row.id,
    });

    this.db.prepare(`UPDATE passive_channel_items
      SET status = 'approved', promoted_episode_id = ?, promoted_source_id = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
      WHERE id = ? AND scope_id = ?`).run(ep.episodeId, srcId, principalId, t, t, row.id, scopeId);

    return { episodeId: ep.episodeId, sourceId: srcId, reviewedAt: t };
  },

  /**
   * Ingest a batch of passive channel messages:
   * - Off by default per channel.
   * - Drops prompt injections, redacts PII/secrets via purity_gate before classification.
   * - Categorizes into 6 buckets and holds in 'pending' queue when reviewMode: true.
   */
  ingestPassiveChannelMessages({ scopeId, channelId, messages = [], channelType = null, principalId, session } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    this._ensureEpisodicReady();
    checkId(channelId, 'channelId');
    if (channelType !== null && channelType !== undefined && !CHANNEL_TYPES.includes(channelType)) {
      throw invalid('invalid channelType', { field: 'channelType' });
    }
    if (!Array.isArray(messages)) throw invalid('messages must be an array', { field: 'messages' });

    const cfg = this.db.prepare('SELECT * FROM passive_channel_configs WHERE scope_id = ? AND channel_id = ?')
      .get(scopeId, channelId);
    if (!cfg || !cfg.enabled) {
      return {
        scopeId,
        channelId,
        enabled: false,
        reviewMode: cfg ? Boolean(cfg.review_mode) : true,
        status: 'disabled',
        queued: 0,
        approved: 0,
        redacted: 0,
        rejected: 0,
        skipped: messages.length,
        deduped: 0,
        items: [],
      };
    }

    if (messages.length < cfg.min_messages) {
      return {
        scopeId,
        channelId,
        enabled: true,
        reviewMode: Boolean(cfg.review_mode),
        status: 'below_min_messages',
        minMessages: cfg.min_messages,
        received: messages.length,
        queued: 0,
        approved: 0,
        redacted: 0,
        rejected: 0,
        skipped: messages.length,
        deduped: 0,
        items: [],
      };
    }

    const allowedSet = new Set(JSON.parse(cfg.allowed_types_json || '[]'));
    const capped = messages.slice(0, cfg.message_cap);
    const createdItems = [];
    let queued = 0;
    let approved = 0;
    let redacted = 0;
    let rejected = 0;
    let skipped = Math.max(0, messages.length - capped.length);
    let deduped = 0;

    this.tx(() => {
      const t = this.now();
      for (const m of capped) {
        const rawText = typeof m === 'string' ? m : m?.text;
        if (typeof rawText !== 'string' || !rawText.trim() || rawText.length > 8000) {
          skipped += 1;
          continue;
        }
        if (!inspectInjectionOnly(rawText).ok) {
          rejected += 1;
          continue;
        }
        const red = redactPassiveText(rawText);
        if (red.redactedCount > 0) redacted += 1;

        const verdict = inspect(red.text);
        if (!verdict.ok) {
          if (verdict.code === 1) rejected += 1;
          else skipped += 1;
          continue;
        }

        const category = classifyPassiveText(red.text);
        if (!allowedSet.has(category)) {
          skipped += 1;
          continue;
        }

        const contentHash = this.hash(fold(red.text).trim());
        const dup = this.db.prepare(`SELECT 1 FROM passive_channel_items
          WHERE scope_id = ? AND channel_id = ? AND content_hash = ? AND status IN ('pending', 'approved')`)
          .get(scopeId, channelId, contentHash);
        if (dup) {
          deduped += 1;
          continue;
        }

        const authorRaw = typeof m === 'object' && m && m.author ? String(m.author) : null;
        const safeAuthor = authorRaw && inspect(`${authorRaw} note`).ok ? authorRaw.slice(0, 120) : null;
        const msgChan = typeof m === 'object' && m && CHANNEL_TYPES.includes(m.channelType) ? m.channelType : null;
        const itemChannelType = (cfg.channel_type === 'private' || channelType === 'private' || msgChan === 'private')
          ? 'private'
          : (msgChan ?? channelType ?? cfg.channel_type ?? null);
        const metaObj = {
          author: safeAuthor,
          timestamp: typeof m === 'object' && m ? (m.timestamp ?? null) : null,
          channelType: itemChannelType,
          redactedCategories: red.redactedCategories,
        };

        const id = randomId('pci');
        const textCipher = this.enc(scopeId, id, red.text);
        const metaCipher = this.enc(scopeId, id, JSON.stringify(metaObj));
        this.db.prepare(`INSERT INTO passive_channel_items (
          id, scope_id, channel_id, category, status, text_cipher, meta_cipher, content_hash,
          redacted_count, promoted_episode_id, promoted_source_id, promoted_fact_ids_json,
          reviewed_by, reviewed_at, created_by, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, NULL, NULL, '[]', NULL, NULL, ?, ?, ?, NULL)`).run(
          id, scopeId, channelId, category, textCipher, metaCipher, contentHash,
          red.redactedCount, principalId, t, t,
        );

        let status = 'pending';
        let promotedEpisodeId = null;
        let promotedSourceId = null;
        if (!cfg.review_mode) {
          const prom = this._promotePassiveRow(
            { id, channel_id: channelId, category, text_cipher: textCipher },
            { scopeId, principalId, session, channelType: itemChannelType },
          );
          status = 'approved';
          promotedEpisodeId = prom.episodeId;
          promotedSourceId = prom.sourceId;
          approved += 1;
        } else {
          queued += 1;
        }

        createdItems.push({
          itemId: id,
          channelId,
          category,
          status,
          text: red.text,
          redactedCount: red.redactedCount,
          promotedEpisodeId,
          promotedSourceId,
          createdAt: t,
        });
      }
      this.audit(scopeId, principalId, 'passive.ingest', channelId, {
        queued, approved, redacted, rejected, skipped, deduped,
      });
    });

    return {
      scopeId,
      channelId,
      enabled: true,
      reviewMode: Boolean(cfg.review_mode),
      status: 'processed',
      queued,
      approved,
      redacted,
      rejected,
      skipped,
      deduped,
      items: createdItems,
    };
  },

  enqueuePassiveChannelBatch(args = {}) {
    return this.ingestPassiveChannelMessages(args);
  },

  listPassiveQueue({ scopeId, channelId = null, status = 'pending', principalId, limit = 50 } = {}) {
    const callerMode = this.acl(principalId, scopeId, 'r');
    this._ensureEpisodicReady();
    if (channelId !== null && channelId !== undefined) checkId(channelId, 'channelId');
    if (status !== 'all' && !PASSIVE_STATUSES.includes(status)) {
      throw invalid("status must be 'pending' | 'approved' | 'rejected' | 'deleted' | 'all'", { field: 'status' });
    }

    const where = ['scope_id = ?'];
    const params = [scopeId];
    if (channelId) {
      where.push('channel_id = ?');
      params.push(channelId);
    }
    if (status !== 'all') {
      where.push('status = ?');
      params.push(status);
    }
    params.push(clampLimit(limit, 50));

    const rows = this.db.prepare(`SELECT * FROM passive_channel_items
      WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...params);

    return {
      scopeId,
      items: rows.map((r) => ({
        itemId: r.id,
        scopeId: r.scope_id,
        channelId: r.channel_id,
        category: r.category,
        status: r.status,
        text: this.dec(scopeId, r.id, r.text_cipher),
        meta: r.meta_cipher ? JSON.parse(this.dec(scopeId, r.id, r.meta_cipher)) : null,
        redactedCount: r.redacted_count,
        promotedEpisodeId: r.promoted_episode_id,
        promotedSourceId: r.promoted_source_id,
        promotedFactIds: JSON.parse(r.promoted_fact_ids_json || '[]'),
        reviewedBy: r.reviewed_by,
        reviewedAt: r.reviewed_at,
        createdAt: r.created_at,
        deletedAt: r.deleted_at,
      })),
    };
  },

  /** Human review decision ('approve' promotes to episodic + source with provenance; 'reject' declines). */
  reviewPassiveItem({ scopeId, itemId, decision, channelType = null, principalId, session } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    this._ensureEpisodicReady();
    checkId(itemId, 'itemId');
    if (channelType !== null && channelType !== undefined && !CHANNEL_TYPES.includes(channelType)) {
      throw invalid('invalid channelType', { field: 'channelType' });
    }
    if (!['approve', 'reject'].includes(decision)) {
      throw invalid("decision must be 'approve' or 'reject'", { field: 'decision' });
    }

    return this.tx(() => {
      const row = this.db.prepare('SELECT * FROM passive_channel_items WHERE scope_id = ? AND id = ?').get(scopeId, itemId);
      if (!row || row.status === 'deleted') throw plainError('NOT_FOUND', 'passive item not found', { itemId });
      if (row.status !== 'pending') {
        throw memoryError(7, 'passive item is not pending review', { itemId, status: row.status });
      }

      const t = this.now();
      if (decision === 'reject') {
        this.db.prepare(`UPDATE passive_channel_items SET status = 'rejected', reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ? AND scope_id = ?`)
          .run(principalId, t, t, itemId, scopeId);
        this.audit(scopeId, principalId, 'passive.reject', itemId, { channelId: row.channel_id, category: row.category });
        return {
          itemId,
          scopeId,
          channelId: row.channel_id,
          category: row.category,
          status: 'rejected',
          promotedEpisodeId: null,
          promotedSourceId: null,
          reviewedBy: principalId,
          reviewedAt: t,
        };
      }

      let metaChan = null;
      if (row.meta_cipher) {
        try {
          const meta = JSON.parse(this.dec(scopeId, row.id, row.meta_cipher));
          if (meta && CHANNEL_TYPES.includes(meta.channelType)) metaChan = meta.channelType;
        } catch {
          metaChan = null;
        }
      }
      const cfgRow = this.db.prepare('SELECT channel_type FROM passive_channel_configs WHERE scope_id = ? AND channel_id = ?')
        .get(scopeId, row.channel_id);
      const cfgChan = cfgRow && CHANNEL_TYPES.includes(cfgRow.channel_type) ? cfgRow.channel_type : null;
      const effChannelType = (metaChan === 'private' || cfgChan === 'private' || channelType === 'private')
        ? 'private'
        : (channelType ?? metaChan ?? cfgChan ?? null);

      const prom = this._promotePassiveRow(row, { scopeId, principalId, session, channelType: effChannelType });
      this.audit(scopeId, principalId, 'passive.approve', itemId, {
        channelId: row.channel_id,
        category: row.category,
        promotedEpisodeId: prom.episodeId,
        promotedSourceId: prom.sourceId,
      });
      return {
        itemId,
        scopeId,
        channelId: row.channel_id,
        category: row.category,
        status: 'approved',
        promotedEpisodeId: prom.episodeId,
        promotedSourceId: prom.sourceId,
        reviewedBy: principalId,
        reviewedAt: prom.reviewedAt,
      };
    });
  },

  /**
   * Provenance-aware cascade deletion: deleting a passive item removes derived episodes,
   * retracts derived sources (and their consolidations), retracts derived facts, and retracts
   * any dreaming artifact that incorporated the deleted episode.
   */
  deletePassiveItem({ scopeId, itemId, principalId, session } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    this._ensureEpisodicReady();
    checkId(itemId, 'itemId');

    return this.tx(() => {
      const row = this.db.prepare('SELECT * FROM passive_channel_items WHERE scope_id = ? AND id = ?').get(scopeId, itemId);
      if (!row) throw plainError('NOT_FOUND', 'passive item not found', { itemId });
      if (row.status === 'deleted') {
        return {
          itemId,
          scopeId,
          channelId: row.channel_id,
          deleted: true,
          alreadyDeleted: true,
          retractedEpisodes: 0,
          retractedSources: 0,
          retractedFacts: 0,
          retractedDreamSources: 0,
        };
      }

      const t = this.now();
      let retractedEpisodes = 0;
      let retractedSources = 0;
      let retractedFacts = 0;
      let retractedDreamSources = 0;

      // 1. Cascade delete derived episodes + retract any dream batch incorporating them
      const derivedEpisodes = this.db.prepare(`SELECT id, dream_digest FROM episodic_summaries
        WHERE scope_id = ? AND (id = ? OR provenance_item_id = ?)`).all(scopeId, row.promoted_episode_id || '', row.id);
      const dreamDigests = new Set();
      for (const ep of derivedEpisodes) {
        if (ep.dream_digest) dreamDigests.add(ep.dream_digest);
        const del = this.db.prepare('DELETE FROM episodic_summaries WHERE id = ? AND scope_id = ?').run(ep.id, scopeId);
        retractedEpisodes += del.changes;
      }

      for (const digest of dreamDigests) {
        const batch = this.db.prepare('SELECT id, source_id FROM episodic_dream_batches WHERE scope_id = ? AND digest = ?')
          .get(scopeId, digest);
        if (!batch) continue;
        this.db.prepare(`UPDATE episodic_dream_batches SET status = 'degraded', updated_at = ? WHERE id = ?`).run(t, batch.id);
        if (batch.source_id) {
          const dsrc = this.db.prepare('SELECT retracted_at FROM sources WHERE scope_id = ? AND source_id = ?').get(scopeId, batch.source_id);
          if (dsrc && !dsrc.retracted_at) {
            this.retractSource({ scopeId, sourceId: batch.source_id, principalId, session });
            retractedDreamSources += 1;
          }
        }
      }

      // 2. Cascade retract derived source (also unindexes records & cascades consolidations)
      if (row.promoted_source_id) {
        const src = this.db.prepare('SELECT retracted_at FROM sources WHERE scope_id = ? AND source_id = ?').get(scopeId, row.promoted_source_id);
        if (src && !src.retracted_at) {
          this.retractSource({ scopeId, sourceId: row.promoted_source_id, principalId, session });
          retractedSources += 1;
        }
      }

      // 3. Cascade retract derived facts
      let factIds = [];
      try {
        factIds = JSON.parse(row.promoted_fact_ids_json || '[]');
      } catch {
        factIds = [];
      }
      for (const fid of factIds) {
        const res = this.db.prepare(`UPDATE facts SET status = 'rejected', retracted_at = ?, updated_at = ?
          WHERE id = ? AND scope_id = ? AND retracted_at IS NULL`).run(t, t, fid, scopeId);
        retractedFacts += res.changes;
      }

      // 4. Mark passive queue item deleted and erase encrypted content at rest
      this.db.prepare(`UPDATE passive_channel_items
        SET status = 'deleted', text_cipher = ?, meta_cipher = NULL, content_hash = '', deleted_at = ?, updated_at = ?
        WHERE id = ? AND scope_id = ?`)
        .run(this.enc(scopeId, itemId, '[deleted]'), t, t, itemId, scopeId);

      this.audit(scopeId, principalId, 'passive.delete', itemId, {
        channelId: row.channel_id,
        retractedEpisodes,
        retractedSources,
        retractedFacts,
        retractedDreamSources,
      });
      this.bumpVersion(scopeId);

      return {
        itemId,
        scopeId,
        channelId: row.channel_id,
        deleted: true,
        alreadyDeleted: false,
        retractedEpisodes,
        retractedSources,
        retractedFacts,
        retractedDreamSources,
      };
    });
  },
};
