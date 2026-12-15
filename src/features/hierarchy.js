// Hierarchical recall L0 → L1 → L2 (progressive context packing), consolidated knowledge tree browsing and ACL-checked source drill-down.
import { decodeCursor, encodeCursor } from '../cursor.js';
import { invalid, memoryError, plainError } from '../errors.js';
import { TOKEN_BUDGETS } from '../ports/recall_time_buckets.js';
import { escapeXml, estimateTokens, fold, formatEvidenceBlock, splitSentences, tokenize } from '../text.js';
import { compressRecallResult, normalizeHeadroomOptions } from './headroom.js';
import { evaluateCompressionProbes } from './compression_probes.js';
import { MODE_RANK, checkId, clampLimit } from '../util.js';
import {
  LIMITS,
  accentExactRatio,
  extractContentTerms,
  extractIdentifiers,
  framingText,
  queryCoverage,
  stripQueryEnvelope,
  trimIslandArraysToBudget,
} from './recall.js';
import { formatUnifiedContextBlocks } from './unified_recall.js';

export const DEPTH_MODES = Object.freeze(['auto', 'L0', 'L1', 'L2']);

const VALID_LAYERS = Object.freeze(['L0', 'L1', 'L2']);
const DEFAULT_L0_MAX_CHARS = 220;
const AUTO_L2_MIN_TOKENS = 8000;
const AUTO_L2_MAX_BUDGET_SHARE = 0.35;
const MIN_TRUNCATED_CHARS = 32;

/**
 * Trims a string at a word boundary so the result length is always <= maxChars.
 */
function truncateAtWordBoundary(text, maxChars) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  const cap = Math.max(1, Math.floor(Number(maxChars) || 1));
  if (s.length <= cap) return s;
  if (cap === 1) return '…';
  if (s[cap - 1] === ' ') {
    const clean = s.slice(0, cap - 1).trimEnd();
    return clean ? `${clean}…` : '…';
  }
  const slice = s.slice(0, cap - 1);
  const sp = slice.lastIndexOf(' ');
  const cutBase = sp >= Math.floor((cap - 1) * 0.5) ? slice.slice(0, sp).trimEnd() : slice.trimEnd();
  return `${cutBase || slice}…`;
}

function normalizeSentences(sentences) {
  let rawList;
  if (Array.isArray(sentences)) rawList = sentences;
  else if (typeof sentences === 'string') rawList = splitSentences(sentences).map((s) => s.text);
  else return [];

  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const raw = typeof item === 'string' ? item : (item && typeof item.text === 'string' ? item.text : '');
    const cleaned = raw.replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    const key = fold(cleaned);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function isInformativeSentence(s) {
  return /[\p{L}\p{N}]/u.test(s);
}

function queryBigramRatio(sentence, qTerms) {
  if (qTerms.length < 2) return 0;
  const foldedSentence = ` ${fold(sentence).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  let pairs = 0;
  let hits = 0;
  for (let i = 0; i + 1 < qTerms.length; i += 1) {
    const bg = `${qTerms[i].folded} ${qTerms[i + 1].folded}`;
    pairs += 1;
    if (foldedSentence.includes(` ${bg} `)) hits += 1;
  }
  return pairs ? hits / pairs : 0;
}

/**
 * Picks the 1–2 most signal-rich sentences from the array of L0 sentences (prefers keyword overlap & exact Vietnamese diacritics when a query is given,
 * defaults to the informative opening sentence) and trims at a word boundary so the total is <= maxChars.
 */
export function buildSourceSummaryL0(sentences, query = '', maxChars = DEFAULT_L0_MAX_CHARS) {
  const cap = Math.max(1, Math.floor(Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Number(maxChars) : DEFAULT_L0_MAX_CHARS));
  const cleaned = normalizeSentences(sentences);
  if (!cleaned.length) return '';

  const informative = cleaned.filter(isInformativeSentence);
  const pool = informative.length ? informative : cleaned;

  const pickLeading = () => {
    const first = pool[0];
    if (pool.length === 1 || first.length >= Math.floor(cap * 0.72)) {
      return truncateAtWordBoundary(first, cap);
    }
    const second = pool[1];
    const joined = `${first} ${second}`;
    if (joined.length <= cap) return joined;
    if (first.length < Math.floor(cap * 0.45) && cap - first.length >= 24) {
      return truncateAtWordBoundary(joined, cap);
    }
    return truncateAtWordBoundary(first, cap);
  };

  const qStr = String(query ?? '').trim();
  const qTerms = qStr ? extractContentTerms(qStr) : [];
  if (!qTerms.length) return pickLeading();

  const qFoldedSet = new Set(qTerms.map((t) => t.folded));
  const identifiers = extractIdentifiers(qStr);

  const scored = pool.map((text, idx) => {
    const cov = queryCoverage(text, qStr);
    const acc = accentExactRatio(text, qStr);
    const bigram = queryBigramRatio(text, qTerms);
    let idRatio = 0;
    if (identifiers.length) {
      const lower = text.toLowerCase();
      const idHits = identifiers.filter((id) => lower.includes(id)).length;
      idRatio = idHits / identifiers.length;
    }
    const matchedTerms = new Set(tokenize(text).map((t) => t.folded).filter((w) => qFoldedSet.has(w)));
    const relevance = 1.0 * cov + 0.45 * acc.ratio - 0.30 * acc.mismatchRatio + 0.35 * idRatio + 0.15 * bigram;
    const shortPenalty = text.length < 18 ? 0.05 : 0;
    const headingPenalty = /^#{1,4}\s+/.test(text) && cov < 0.5 ? 0.04 : 0;
    const posBonus = 0.04 / (1 + idx * 0.25);
    const signal = relevance + posBonus - shortPenalty - headingPenalty;
    return { text, idx, relevance, signal, matchedTerms };
  });

  scored.sort((a, b) => b.signal - a.signal || a.idx - b.idx);
  const best1 = scored[0];
  if (!best1 || best1.relevance <= 0) return pickLeading();

  if (best1.text.length >= cap) {
    return truncateAtWordBoundary(best1.text, cap);
  }

  // Only add a second sentence when it adds new query keywords or sentence #1 is too short.
  const rest = scored.slice(1);
  let best2 = null;
  let best2Gain = -Infinity;
  for (const cand of rest) {
    let newTerms = 0;
    for (const w of cand.matchedTerms) {
      if (!best1.matchedTerms.has(w)) newTerms += 1;
    }
    if (newTerms === 0 && best1.text.length >= Math.floor(cap * 0.42)) continue;
    if (newTerms === 0 && cand.relevance <= 0 && cand.idx !== best1.idx + 1) continue;
    const gain = newTerms * 0.6 + cand.relevance + (cand.idx === best1.idx + 1 ? 0.08 : 0);
    if (gain > best2Gain || (gain === best2Gain && best2 && cand.idx < best2.idx)) {
      best2Gain = gain;
      best2 = cand;
    }
  }

  if (!best2) return truncateAtWordBoundary(best1.text, cap);

  const orderedPair = best1.idx < best2.idx ? `${best1.text} ${best2.text}` : `${best2.text} ${best1.text}`;
  if (orderedPair.length <= cap) return orderedPair;

  // When trimming is needed, put sentence #1 first to keep the strongest signal intact.
  if (best1.text.length < Math.floor(cap * 0.65) && cap - best1.text.length >= 36) {
    return truncateAtWordBoundary(`${best1.text} ${best2.text}`, cap);
  }
  return truncateAtWordBoundary(best1.text, cap);
}

function wrapLayeredEvidence(item, text, layer, { datedLines = false, includeHandlesInContext = false } = {}) {
  return formatEvidenceBlock(item, text, { layer, datedLines, includeHandlesInContext });
}

function fitTruncatedEvidence(ctx, item, rawText, layer, wrapOpts, fits) {
  const clean = String(rawText ?? '');
  if (!clean) return null;
  let lo = 1;
  let hi = clean.length;
  let best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const piece = truncateAtWordBoundary(clean, mid);
    const tag = wrapLayeredEvidence(item, piece, layer, wrapOpts);
    if (fits(ctx + tag)) {
      best = { text: piece, tag };
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function stripLayerScratchFields(item, text, layer, truncated) {
  const { l0Text, l1Text, l2Text, originalText, ...rest } = item;
  return {
    ...rest,
    text,
    layer,
    truncated,
  };
}

function resolveItemLayers(item) {
  const l1 = String(item.l1Text ?? item.text ?? item.l0Text ?? item.l2Text ?? '');
  const l0 = String(item.l0Text ?? '').trim() || buildSourceSummaryL0(splitSentences(l1).map((s) => s.text), '', DEFAULT_L0_MAX_CHARS) || l1;
  const l2 = String(item.l2Text ?? '').trim() || l1;
  return { l0, l1, l2 };
}

/**
 * Packs progressive context by L0 / L1 / L2 / auto layer within the token & character budget.
 * All attributes and content are XML-escaped via escapeXml; a frame exceeding the budget → throws 006.
 */
export function selectProgressiveContext({
  framing,
  items = [],
  depth = 'auto',
  maxTokens,
  maxChars,
  datedLines = false,
  includeHandlesInContext = false,
} = {}) {
  if (!DEPTH_MODES.includes(depth)) {
    throw invalid("depth must be 'auto' | 'L0' | 'L1' | 'L2'", { field: 'depth' });
  }
  const frame = String(framing ?? '');
  const tokCap = maxTokens !== undefined && maxTokens !== null
    ? Math.floor(Number(maxTokens))
    : TOKEN_BUDGETS.mid;
  const charCap = maxChars !== undefined && maxChars !== null
    ? Math.floor(Number(maxChars))
    : Math.min(LIMITS.recallMaxChars, Math.max(0, tokCap) * 5);

  const fits = (s) => estimateTokens(s) <= tokCap && s.length <= charCap;
  if (!Number.isFinite(tokCap) || !Number.isFinite(charCap) || !fits(frame)) {
    throw memoryError(6, 'budget too small for the trust framing', {
      maxTokens: tokCap,
      maxChars: charCap,
      framingChars: frame.length,
    });
  }

  const wrapOpts = { datedLines, includeHandlesInContext };
  const layerCounts = { L0: 0, L1: 0, L2: 0 };
  if (!Array.isArray(items) || items.length === 0) {
    return { context: frame, items: [], truncated: false, layerCounts };
  }

  const fullSlots = tokCap <= 1600 ? 2 : (tokCap <= 4500 ? 4 : 6);
  const kept = [];
  const seenL2Sources = new Map();
  let ctx = frame;
  let fullUsed = 0;
  let anyDowngradedOrCut = false;
  let droppedForBudget = false;

  const emit = (item, text, layer, isCut) => {
    const tag = wrapLayeredEvidence(item, text, layer, wrapOpts);
    if (!fits(ctx + tag)) return false;
    ctx += tag;
    layerCounts[layer] += 1;
    kept.push(stripLayerScratchFields(item, text, layer, isCut));
    if (isCut) anyDowngradedOrCut = true;
    return true;
  };

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const { l0, l1, l2 } = resolveItemLayers(item);
    const hasSourceId = Boolean(item.source?.sourceId);
    const sourceKey = hasSourceId ? `${item.source.sourceId}@${item.source?.revision ?? ''}` : '';

    // If the full L2 text of the same (sourceId, revision) is already in the context, merge compactly to avoid repeating child passages.
    if (hasSourceId && seenL2Sources.get(sourceKey) === l2) {
      continue;
    }

    if (depth === 'L0') {
      if (emit(item, l0, 'L0', false)) continue;
      if (kept.length === 0) {
        const fitted = fitTruncatedEvidence(ctx, item, l0, 'L0', wrapOpts, fits);
        if (fitted && emit(item, fitted.text, 'L0', fitted.text !== l0)) continue;
      }
      droppedForBudget = true;
      continue;
    }

    if (depth === 'L1') {
      if (emit(item, l1, 'L1', false)) continue;
      if (kept.length === 0) {
        const fitted = fitTruncatedEvidence(ctx, item, l1, 'L1', wrapOpts, fits);
        if (fitted && emit(item, fitted.text, 'L1', fitted.text !== l1)) continue;
      }
      droppedForBudget = true;
      continue;
    }

    if (depth === 'L2') {
      if (emit(item, l2, 'L2', false)) {
        if (hasSourceId) seenL2Sources.set(sourceKey, l2);
        continue;
      }
      // L2 is too large for the remaining budget: fall back to L1 with the actual layer label.
      if (emit(item, l1, 'L1', false)) {
        anyDowngradedOrCut = true;
        continue;
      }
      if (kept.length === 0) {
        const fitted = fitTruncatedEvidence(ctx, item, l1, 'L1', wrapOpts, fits);
        if (fitted && emit(item, fitted.text, 'L1', true)) continue;
      }
      droppedForBudget = true;
      continue;
    }

    // depth === 'auto'
    if (fullUsed < fullSlots) {
      if (kept.length === 0 && tokCap >= AUTO_L2_MIN_TOKENS && l2) {
        const l2Tag = wrapLayeredEvidence(item, l2, 'L2', wrapOpts);
        const withinShare = estimateTokens(l2Tag) <= Math.floor(tokCap * AUTO_L2_MAX_BUDGET_SHARE)
          && l2Tag.length <= Math.floor(charCap * AUTO_L2_MAX_BUDGET_SHARE);
        if (withinShare && fits(ctx + l2Tag)) {
          ctx += l2Tag;
          layerCounts.L2 += 1;
          fullUsed += 1;
          kept.push(stripLayerScratchFields(item, l2, 'L2', false));
          if (hasSourceId) seenL2Sources.set(sourceKey, l2);
          continue;
        }
      }

      if (emit(item, l1, 'L1', false)) {
        fullUsed += 1;
        continue;
      }

      if (kept.length === 0) {
        const fittedL1 = fitTruncatedEvidence(ctx, item, l1, 'L1', wrapOpts, fits);
        if (fittedL1 && fittedL1.text.length >= Math.min(MIN_TRUNCATED_CHARS, l1.length)) {
          if (emit(item, fittedL1.text, 'L1', fittedL1.text !== l1)) {
            fullUsed += 1;
            continue;
          }
        }
        if (emit(item, l0, 'L0', false)) {
          anyDowngradedOrCut = true;
          fullUsed += 1;
          continue;
        }
        const fittedL0 = fitTruncatedEvidence(ctx, item, l0, 'L0', wrapOpts, fits);
        if (fittedL0 && emit(item, fittedL0.text, 'L0', true)) {
          fullUsed += 1;
          continue;
        }
        droppedForBudget = true;
        continue;
      }

      // The priority rank no longer has room for full L1 → automatically compress to L0 instead of dropping it.
      if (emit(item, l0, 'L0', false)) {
        anyDowngradedOrCut = true;
        fullUsed += 1;
        continue;
      }
      droppedForBudget = true;
      continue;
    }

    // Rank >= fullSlots: automatically compress to L0 to fit more supporting sources in the same budget.
    if (emit(item, l0, 'L0', false)) continue;
    if (kept.length === 0) {
      const fitted = fitTruncatedEvidence(ctx, item, l0, 'L0', wrapOpts, fits);
      if (fitted && emit(item, fitted.text, 'L0', fitted.text !== l0)) continue;
    }
    droppedForBudget = true;
  }

  return {
    context: ctx,
    items: kept,
    truncated: droppedForBudget || anyDowngradedOrCut,
    layerCounts,
  };
}

function validateBudgetBounds(args) {
  const budget = args.budget ?? 'mid';
  const tier = typeof budget === 'number' ? budget : TOKEN_BUDGETS[budget];
  if (!Number.isFinite(tier) || tier < 1) {
    throw invalid("budget must be 'low' | 'mid' | 'high' or a positive number");
  }
  if (tier > LIMITS.recallMaxTokens) {
    throw memoryError(6, 'token budget above ceiling', { max: LIMITS.recallMaxTokens });
  }
  let maxTokens = tier;
  if (args.maxTokens !== undefined) {
    const n = Number(args.maxTokens);
    if (!Number.isFinite(n) || n < 1) throw invalid('maxTokens must be positive');
    if (n > LIMITS.recallMaxTokens) {
      throw memoryError(6, 'maxTokens above ceiling', { max: LIMITS.recallMaxTokens });
    }
    maxTokens = Math.min(tier, Math.floor(n));
  }
  let maxChars = Math.min(LIMITS.recallMaxChars, maxTokens * 5);
  if (args.maxChars !== undefined) {
    const n = Number(args.maxChars);
    if (!Number.isFinite(n) || n < 1) throw invalid('maxChars must be positive');
    if (n > LIMITS.recallMaxChars) {
      throw memoryError(6, 'maxChars above ceiling', { max: LIMITS.recallMaxChars });
    }
    maxChars = Math.floor(n);
  }
  return { maxTokens, maxChars };
}

export const hierarchyMethods = {
  /**
   * Hierarchical recall L0 → L1 → L2: checks ACL & budget first, takes a rich candidate pool from recall(),
   * supplements L0/L2 from encrypted source_chunks (right scope, revision, not revoked), then packs progressively.
   */
  async recallLayered(args = {}) {
    const {
      scopeId,
      principalId,
      depth = 'auto',
      deviceLocal = false,
      datedLines = false,
      includeHandlesInContext = false,
      stripEnvelope = true,
      stripPatterns = null,
    } = args;

    this.acl(principalId, scopeId, 'r');
    if (!DEPTH_MODES.includes(depth)) {
      throw invalid("depth must be 'auto' | 'L0' | 'L1' | 'L2'", { field: 'depth' });
    }

    const { maxTokens, maxChars } = validateBudgetBounds(args);
    const framing = framingText(scopeId);
    if (estimateTokens(framing) > maxTokens || framing.length > maxChars) {
      throw memoryError(6, 'budget too small for the trust framing', {
        maxTokens,
        maxChars,
        framingChars: framing.length,
      });
    }

    const candidateLimit = args.limit !== undefined ? args.limit : (depth === 'L0' ? 24 : 16);
    const fetchMaxTokens = Math.min(LIMITS.recallMaxTokens, Math.max(maxTokens, 6000));
    const fetchMaxChars = LIMITS.recallMaxChars;

    const base = await this.recall({
      ...args,
      headroom: false,
      budget: fetchMaxTokens,
      maxTokens: fetchMaxTokens,
      maxChars: fetchMaxChars,
      limit: candidateLimit,
    });

    const withProbes = Boolean(args.withProbes);
    if (base.abstained) {
      return {
        ...base,
        usage: {
          tokens: estimateTokens(base.context),
          chars: base.context.length,
          maxTokens,
          maxChars,
        },
        depth,
        layerCounts: { L0: 0, L1: 0, L2: 0 },
        ...(withProbes ? { compressionProbes: evaluateCompressionProbes('', '') } : {}),
      };
    }

    const baseVerifiedFacts = Array.isArray(base.verifiedFacts) ? base.verifiedFacts : [];
    const baseActiveLessons = Array.isArray(base.activeLessons) ? base.activeLessons : [];
    const baseVaultMatches = Array.isArray(base.vaultMatches) ? base.vaultMatches : [];
    const hasIslandHits = baseVerifiedFacts.length > 0 || baseActiveLessons.length > 0 || baseVaultMatches.length > 0;

    // Support islandsOnlyMode in recallLayered when memory_records is empty but the 3 knowledge islands have verified results.
    if (base.items.length === 0 && !base.abstained && hasIslandHits) {
      let finalCtx = base.context;
      let islandTruncated = Boolean(base.truncated);
      if (finalCtx.length > maxChars || estimateTokens(finalCtx) > maxTokens) {
        let budgetChars = Math.min(2000, Math.max(0, maxChars - framing.length - 1));
        let fittedBlock = '';
        for (let stepIdx = 0; stepIdx < 8 && budgetChars >= 48; stepIdx += 1) {
          const formatted = formatUnifiedContextBlocks({
            verifiedFacts: baseVerifiedFacts,
            activeLessons: baseActiveLessons,
            vaultMatches: baseVaultMatches,
            maxChars: budgetChars,
          });
          if (!formatted.text) break;
          const trial = `${framing}${formatted.text}\n`;
          if (trial.length <= maxChars && estimateTokens(trial) <= maxTokens) {
            fittedBlock = `${formatted.text}\n`;
            islandTruncated = formatted.truncated;
            break;
          }
          budgetChars = Math.floor(budgetChars * 0.78);
        }
        finalCtx = framing + fittedBlock;
        if (!fittedBlock) islandTruncated = true;
      }
      const trimmedIslands = trimIslandArraysToBudget({
        verifiedFacts: baseVerifiedFacts,
        activeLessons: baseActiveLessons,
        vaultMatches: baseVaultMatches,
        maxChars,
      });
      const earlyPayload = {
        items: [],
        verifiedFacts: trimmedIslands.verifiedFacts,
        activeLessons: trimmedIslands.activeLessons,
        vaultMatches: trimmedIslands.vaultMatches,
        framing,
        context: finalCtx,
        usage: {
          tokens: estimateTokens(finalCtx),
          chars: finalCtx.length,
          maxTokens,
          maxChars,
        },
        truncated: islandTruncated || trimmedIslands.truncated,
        degraded: base.degraded,
        abstained: false,
        abstainReason: null,
        admission: base.admission,
        candidatesEvaluated: base.candidatesEvaluated,
        window: base.window,
        depth,
        layerCounts: { L0: 0, L1: 0, L2: 0 },
      };
      const earlyHr = normalizeHeadroomOptions(args.headroom);
      const earlyOut = earlyHr
        ? compressRecallResult(earlyPayload, { ...earlyHr, query: stripEnvelope ? stripQueryEnvelope(args.query, stripPatterns) : String(args.query ?? ''), datedLines, includeHandlesInContext })
        : earlyPayload;
      return withProbes
        ? { ...earlyOut, compressionProbes: evaluateCompressionProbes(base.context, earlyOut.context) }
        : earlyOut;
    }

    const effectiveQuery = stripEnvelope ? stripQueryEnvelope(args.query, stripPatterns) : String(args.query ?? '');
    const srcStmt = this.db.prepare('SELECT revision, channel_type, retracted_at FROM sources WHERE scope_id = ? AND source_id = ?');
    const chunkStmt = this.db.prepare(`SELECT id, layer, ordinal, start_offset, end_offset, text_cipher, record_id
      FROM source_chunks
      WHERE scope_id = ? AND source_id = ? AND revision = ? AND retracted_at IS NULL
      ORDER BY layer ASC, ordinal ASC`);
    const privRecStmt = this.db.prepare(`SELECT 1 FROM memory_records
      WHERE scope_id = ? AND source_id = ? AND channel_type = 'private' AND retracted_at IS NULL AND superseded_at IS NULL LIMIT 1`);

    const sourceCache = new Map();
    const loadSourceLayers = (sourceId, revision) => {
      const cacheKey = `${sourceId}@${revision}`;
      if (sourceCache.has(cacheKey)) return sourceCache.get(cacheKey);
      const src = srcStmt.get(scopeId, sourceId);
      if (!src || src.retracted_at || src.revision !== revision) {
        sourceCache.set(cacheKey, null);
        return null;
      }
      if (!deviceLocal && (src.channel_type === 'private' || privRecStmt.get(scopeId, sourceId))) {
        sourceCache.set(cacheKey, null);
        return null;
      }
      const rows = chunkStmt.all(scopeId, sourceId, revision);
      const l0Chunks = [];
      const l1ByRecord = new Map();
      const l2Texts = [];
      for (const r of rows) {
        if (r.layer === 'L0') {
          l0Chunks.push({
            start: r.start_offset,
            end: r.end_offset,
            text: this.dec(scopeId, r.id, r.text_cipher),
          });
        } else if (r.layer === 'L1') {
          if (r.record_id) {
            l1ByRecord.set(r.record_id, {
              id: r.id,
              start: r.start_offset,
              end: r.end_offset,
              cipher: r.text_cipher,
            });
          }
        } else if (r.layer === 'L2') {
          l2Texts.push(this.dec(scopeId, r.id, r.text_cipher));
        }
      }
      const entry = {
        l0Chunks,
        l1ByRecord,
        l2Text: l2Texts.join('\n\n'),
      };
      sourceCache.set(cacheKey, entry);
      return entry;
    };

    const enriched = [];
    for (const item of base.items) {
      const layerData = loadSourceLayers(item.source.sourceId, item.source.revision);
      if (!layerData) continue;

      const l1Meta = layerData.l1ByRecord.get(item.recordId);
      const l1Text = item.truncated && l1Meta
        ? this.dec(scopeId, l1Meta.id, l1Meta.cipher)
        : item.text;

      let l0Sentences;
      if (l1Meta && layerData.l0Chunks.length) {
        const overlapping = layerData.l0Chunks
          .filter((c) => c.end > l1Meta.start && c.start < l1Meta.end)
          .map((c) => c.text);
        l0Sentences = overlapping.length ? overlapping : layerData.l0Chunks.map((c) => c.text);
      } else if (layerData.l0Chunks.length) {
        l0Sentences = layerData.l0Chunks.map((c) => c.text);
      } else {
        l0Sentences = splitSentences(l1Text).map((s) => s.text);
      }

      const l0Text = buildSourceSummaryL0(l0Sentences, effectiveQuery, DEFAULT_L0_MAX_CHARS) || l1Text;
      const l2Text = layerData.l2Text || l1Text;

      enriched.push({
        ...item,
        l0Text,
        l1Text,
        l2Text,
      });
    }

    const packed = selectProgressiveContext({
      framing,
      items: enriched,
      depth,
      maxTokens,
      maxChars,
      datedLines,
      includeHandlesInContext,
    });

    let finalContext = packed.context;
    let extraTruncated = false;
    if (hasIslandHits) {
      const remainingChars = maxChars - finalContext.length - 1;
      if (remainingChars >= 48) {
        let budgetChars = Math.min(2000, remainingChars);
        for (let stepIdx = 0; stepIdx < 8 && budgetChars >= 48; stepIdx += 1) {
          const formatted = formatUnifiedContextBlocks({
            verifiedFacts: baseVerifiedFacts,
            activeLessons: baseActiveLessons,
            vaultMatches: baseVaultMatches,
            maxChars: budgetChars,
          });
          if (!formatted.text) break;
          const trial = `${finalContext}${formatted.text}\n`;
          if (trial.length <= maxChars && estimateTokens(trial) <= maxTokens) {
            finalContext = trial;
            if (formatted.truncated) extraTruncated = true;
            break;
          }
          budgetChars = Math.floor(budgetChars * 0.78);
        }
      } else {
        extraTruncated = true;
      }
    }
    const trimmedIslands = trimIslandArraysToBudget({
      verifiedFacts: baseVerifiedFacts,
      activeLessons: baseActiveLessons,
      vaultMatches: baseVaultMatches,
      maxChars,
    });

    const layeredPayload = {
      items: packed.items,
      verifiedFacts: trimmedIslands.verifiedFacts,
      activeLessons: trimmedIslands.activeLessons,
      vaultMatches: trimmedIslands.vaultMatches,
      framing,
      context: finalContext,
      usage: {
        tokens: estimateTokens(finalContext),
        chars: finalContext.length,
        maxTokens,
        maxChars,
      },
      truncated: packed.truncated || extraTruncated || trimmedIslands.truncated,
      degraded: base.degraded,
      abstained: false,
      abstainReason: null,
      admission: base.admission,
      candidatesEvaluated: base.candidatesEvaluated,
      window: base.window,
      depth,
      layerCounts: packed.layerCounts,
    };
    const headroomOpts = normalizeHeadroomOptions(args.headroom);
    const finalOut = headroomOpts
      ? compressRecallResult(layeredPayload, { ...headroomOpts, query: effectiveQuery, datedLines, includeHandlesInContext })
      : layeredPayload;
    if (withProbes) {
      const baselineParts = enriched
        .map((e) => (depth === 'L2' ? (e.l2Text || e.l1Text || e.text || '') : (e.l1Text || e.text || '')))
        .filter(Boolean);
      if (hasIslandHits) {
        const rawIsland = formatUnifiedContextBlocks({
          verifiedFacts: baseVerifiedFacts,
          activeLessons: baseActiveLessons,
          vaultMatches: baseVaultMatches,
          maxChars: 8000,
        });
        if (rawIsland.text) baselineParts.push(rawIsland.text);
      }
      return {
        ...finalOut,
        compressionProbes: evaluateCompressionProbes(baselineParts.join('\n'), finalOut.context),
      };
    }
    return finalOut;
  },

  /**
   * Browses the consolidated knowledge tree: live sources (with a one-line L0 summary, keyset pagination)
   * and the Vault branches the principal may read per branchMode().
   */
  browseHierarchy({
    scopeId,
    principalId,
    prefix = '',
    kind = null,
    limit = 50,
    cursor = null,
    deviceLocal = false,
  } = {}) {
    this.acl(principalId, scopeId, 'r');

    if (prefix !== null && prefix !== undefined && typeof prefix !== 'string') {
      throw invalid('prefix must be a string', { field: 'prefix' });
    }
    const cleanPrefix = prefix ? prefix : '';
    if (cleanPrefix.length > 256) {
      throw invalid('prefix is too long', { field: 'prefix', max: 256 });
    }
    let cleanKind = null;
    if (kind !== null && kind !== undefined && kind !== '') {
      cleanKind = checkId(kind, 'kind');
    }

    const pageLimit = clampLimit(limit, 50);
    const cursorKind = `hierarchy:${cleanPrefix}\0${cleanKind ?? ''}\0${deviceLocal ? '1' : '0'}`;

    const where = ['s.scope_id = ?', 's.retracted_at IS NULL'];
    const params = [scopeId];

    if (!deviceLocal) {
      where.push("(s.channel_type IS NULL OR s.channel_type != 'private')");
      where.push(`NOT EXISTS (SELECT 1 FROM memory_records mr
        WHERE mr.scope_id = s.scope_id AND mr.source_id = s.source_id
          AND mr.channel_type = 'private' AND mr.retracted_at IS NULL AND mr.superseded_at IS NULL)`);
    }
    if (cleanPrefix) {
      where.push('substr(s.source_id, 1, ?) = ?');
      params.push(cleanPrefix.length, cleanPrefix);
    }
    if (cleanKind) {
      where.push('s.kind = ?');
      params.push(cleanKind);
    }
    if (cursor) {
      const c = decodeCursor(this.indexSecret, cursor, cursorKind, scopeId);
      where.push('(s.updated_at < ? OR (s.updated_at = ? AND s.source_id > ?))');
      params.push(Number(c.sortValue), Number(c.sortValue), c.tieId);
    }

    params.push(pageLimit + 1);
    const rows = this.db.prepare(`SELECT s.source_id AS sourceId, s.revision, s.kind, s.trust_level AS trustLevel,
      s.channel_type AS channelType, s.created_at AS createdAt, s.updated_at AS updatedAt
      FROM sources s
      WHERE ${where.join(' AND ')}
      ORDER BY s.updated_at DESC, s.source_id ASC
      LIMIT ?`).all(...params);

    const hasMore = rows.length > pageLimit;
    const sliced = hasMore ? rows.slice(0, pageLimit) : rows;
    const last = sliced[sliced.length - 1];
    const nextCursor = hasMore && last
      ? encodeCursor(this.indexSecret, cursorKind, scopeId, last.updatedAt, last.sourceId)
      : null;

    const l0Stmt = this.db.prepare(`SELECT id, text_cipher FROM source_chunks
      WHERE scope_id = ? AND source_id = ? AND revision = ? AND layer = 'L0' AND retracted_at IS NULL
      ORDER BY ordinal ASC LIMIT 2`);
    const l1FallbackStmt = this.db.prepare(`SELECT id, text_cipher FROM source_chunks
      WHERE scope_id = ? AND source_id = ? AND revision = ? AND layer = 'L1' AND retracted_at IS NULL
      ORDER BY ordinal ASC LIMIT 1`);
    const layerCountStmt = this.db.prepare(`SELECT layer, COUNT(*) AS n FROM source_chunks
      WHERE scope_id = ? AND source_id = ? AND revision = ? AND retracted_at IS NULL
      GROUP BY layer`);

    const sources = sliced.map((row) => {
      const l0Rows = l0Stmt.all(scopeId, row.sourceId, row.revision);
      let summarySentences;
      if (l0Rows.length) {
        summarySentences = l0Rows.map((c) => this.dec(scopeId, c.id, c.text_cipher));
      } else {
        const l1Row = l1FallbackStmt.get(scopeId, row.sourceId, row.revision);
        summarySentences = l1Row ? splitSentences(this.dec(scopeId, l1Row.id, l1Row.text_cipher)).map((s) => s.text) : [];
      }
      const chunkCounts = { L0: 0, L1: 0, L2: 0 };
      for (const lc of layerCountStmt.all(scopeId, row.sourceId, row.revision)) {
        if (Object.hasOwn(chunkCounts, lc.layer)) chunkCounts[lc.layer] = lc.n;
      }
      return {
        sourceId: row.sourceId,
        revision: row.revision,
        kind: row.kind,
        trustLevel: row.trustLevel,
        channelType: row.channelType ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        chunkCounts,
        l0Summary: buildSourceSummaryL0(summarySentences, '', DEFAULT_L0_MAX_CHARS),
      };
    });

    const nodes = this.db.prepare('SELECT branch_id, parent_id, label FROM vault_nodes WHERE scope_id = ? ORDER BY branch_id ASC')
      .all(scopeId);
    const parents = new Set(nodes.map((n) => n.parent_id).filter(Boolean));
    const leafCounts = new Map(
      this.db.prepare('SELECT branch_id, COUNT(*) AS n FROM vault_records WHERE scope_id = ? AND archived_at IS NULL GROUP BY branch_id')
        .all(scopeId)
        .map((r) => [r.branch_id, r.n]),
    );

    const authorizedNodes = [];
    const readableIds = new Set();
    for (const n of nodes) {
      const mode = this.branchMode(principalId, scopeId, n.branch_id);
      if (mode && MODE_RANK[mode] >= MODE_RANK.r) {
        authorizedNodes.push({ node: n, mode });
        readableIds.add(n.branch_id);
      }
    }

    const vaultBranches = authorizedNodes.map(({ node, mode }) => {
      const isLeaf = !parents.has(node.branch_id);
      const count = isLeaf ? (leafCounts.get(node.branch_id) || 0) : 0;
      return {
        branchId: node.branch_id,
        parentId: node.parent_id && readableIds.has(node.parent_id) ? node.parent_id : null,
        label: node.label,
        isLeaf,
        recordCount: count,
        mode,
      };
    });

    return {
      scopeId,
      sources,
      vaultBranches,
      nextCursor,
      hasMore,
    };
  },

  /**
   * Drills down into the L0 / L1 / L2 chunks of a live source after checking ACL, private channel and revocation state.
   */
  drillDownSource({
    scopeId,
    principalId,
    sourceId,
    layer = 'L1',
    ordinals = null,
    deviceLocal = false,
  } = {}) {
    this.acl(principalId, scopeId, 'r');
    checkId(sourceId, 'sourceId');
    if (!VALID_LAYERS.includes(layer)) {
      throw invalid("layer must be 'L0' | 'L1' | 'L2'", { field: 'layer' });
    }

    let ordinalSet = null;
    if (ordinals !== null && ordinals !== undefined) {
      if (!Array.isArray(ordinals)) {
        throw invalid('ordinals must be an array of non-negative integers', { field: 'ordinals' });
      }
      ordinalSet = new Set();
      for (const ord of ordinals) {
        if (!Number.isInteger(ord) || ord < 0) {
          throw invalid('ordinals must contain only non-negative integers', { field: 'ordinals' });
        }
        ordinalSet.add(ord);
      }
    }

    const src = this.db.prepare('SELECT * FROM sources WHERE scope_id = ? AND source_id = ?')
      .get(scopeId, sourceId);
    if (!src || src.retracted_at) {
      throw plainError('NOT_FOUND', 'source not found', { sourceId });
    }

    if (!deviceLocal) {
      if (src.channel_type === 'private') {
        throw plainError('NOT_FOUND', 'source not found', { sourceId });
      }
      const hasPrivateRec = this.db.prepare(`SELECT 1 FROM memory_records
        WHERE scope_id = ? AND source_id = ? AND channel_type = 'private' AND retracted_at IS NULL AND superseded_at IS NULL LIMIT 1`)
        .get(scopeId, sourceId);
      if (hasPrivateRec) {
        throw plainError('NOT_FOUND', 'source not found', { sourceId });
      }
    }

    const rows = this.db.prepare(`SELECT id, ordinal, start_offset, end_offset, text_cipher, record_id
      FROM source_chunks
      WHERE scope_id = ? AND source_id = ? AND revision = ? AND layer = ? AND retracted_at IS NULL
      ORDER BY ordinal ASC`).all(scopeId, sourceId, src.revision, layer);

    const totalChunks = rows.length;
    const selected = ordinalSet ? rows.filter((r) => ordinalSet.has(r.ordinal)) : rows;
    const chunks = selected.map((c) => ({
      chunkId: c.id,
      ordinal: c.ordinal,
      start: c.start_offset,
      end: c.end_offset,
      recordId: c.record_id ?? null,
      text: this.dec(scopeId, c.id, c.text_cipher),
    }));

    return {
      scopeId,
      sourceId,
      revision: src.revision,
      layer,
      totalChunks,
      chunks,
    };
  },
};
