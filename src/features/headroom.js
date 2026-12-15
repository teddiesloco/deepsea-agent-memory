// Deterministic, zero-dependency context compressor (Headroom) preserving citations and evidence handles.
import { estimateTokens, fold, formatEvidenceBlock, splitSentences, tokenize } from '../text.js';

export const DEFAULT_HEADROOM_OPTS = Object.freeze({
  dedupe: true,
  maxTokens: null,
  maxChars: null,
  targetRatio: 0.65,
});

const ANCHOR_RE = /\bev1_[A-Za-z0-9_-]{8,}\b|\[(?:fact|vault|lesson):[^\]\n]{1,120}\]|\[[^\s\]\n]{1,120}@\d+\]/g;
const HAS_ANCHOR_RE = /\bev1_[A-Za-z0-9_-]{8,}\b|\[(?:fact|vault|lesson):[^\]\n]{1,120}\]|\[[^\s\]\n]{1,120}@\d+\]/;
const IDENTIFIER_RE = /\b(?:[A-Z]{2,}[-_]?\d+|(?:ev1|src|rec|les|fac)_[A-Za-z0-9_-]+)\b/;
const DATE_OR_NUM_RE = /\d/;
const PROPER_SPAN_RE = /(?:^|\s)\p{Lu}[\p{L}\p{N}_-]*(?:\s+\p{Lu}[\p{L}\p{N}_-]*)+/u;
const BOILERPLATE_ONLY_RE = /^(?:[-_=*#~.…\s]+|(?:ok|okay|oke|thanks|thank you|yes|no|hello|hi|bye|cheers|noted)[.!]?)$/i;
const FILLER_PREFIX_RE = /^(?:by the way|just to note|for context|as a reminder|note that|please note|actually|anyway|basically)[,:]?\s+/i;

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function positiveIntOrNull(v) {
  if (v === undefined || v === null || v === false) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.max(1, Math.floor(n));
}

export function normalizeHeadroomOptions(headroom) {
  if (!headroom) return null;
  if (headroom === true) return { ...DEFAULT_HEADROOM_OPTS };
  if (typeof headroom === 'object') {
    const ratio = Number(headroom.targetRatio);
    return {
      dedupe: headroom.dedupe !== false,
      maxTokens: positiveIntOrNull(headroom.maxTokens),
      maxChars: positiveIntOrNull(headroom.maxChars),
      targetRatio: Number.isFinite(ratio) && ratio > 0 && ratio <= 1 ? ratio : DEFAULT_HEADROOM_OPTS.targetRatio,
    };
  }
  return null;
}

function extractAnchors(text) {
  const anchors = [];
  const seen = new Set();
  for (const m of String(text ?? '').matchAll(ANCHOR_RE)) {
    if (!seen.has(m[0])) {
      seen.add(m[0]);
      anchors.push(m[0]);
    }
  }
  return anchors;
}

function canonicalSentenceKey(sentence) {
  return fold(sentence).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function truncateWords(text, maxChars) {
  const s = String(text ?? '').trim();
  if (maxChars <= 0) return '';
  if (s.length <= maxChars) return s;
  if (maxChars === 1) return s.slice(0, 1);
  const cut = s.slice(0, maxChars - 1);
  const sp = cut.lastIndexOf(' ');
  return `${sp > maxChars * 0.55 ? cut.slice(0, sp) : cut}…`;
}

function fitsStrict(text, maxChars, maxTokens) {
  if (maxChars && text.length > maxChars) return false;
  if (maxTokens && estimateTokens(text) > maxTokens) return false;
  return true;
}

function fitTextBinary(text, maxChars, maxTokens) {
  const clean = String(text ?? '').trim();
  if (!clean) return '';
  if (fitsStrict(clean, maxChars, maxTokens)) return clean;
  let lo = 1;
  let hi = maxChars ? Math.min(clean.length, maxChars) : clean.length;
  let best = '';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const trial = truncateWords(clean, mid);
    if (fitsStrict(trial, maxChars, maxTokens)) {
      best = trial;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best || truncateWords(clean, Math.max(1, maxChars || 1));
}

function appendMissingAnchors(text, anchors, maxChars, maxTokens) {
  const missing = anchors.filter((a) => !text.includes(a));
  if (!missing.length) return text;
  let cur = text;
  for (const anchor of missing) {
    if (cur.includes(anchor)) continue;
    const candidate = cur ? `${cur} ${anchor}` : anchor;
    if (fitsStrict(candidate, maxChars, maxTokens)) {
      cur = candidate;
      continue;
    }
    if (!maxChars && !maxTokens) {
      cur = candidate;
      continue;
    }
    if (fitsStrict(anchor, maxChars, maxTokens)) {
      let lo = 0;
      let hi = cur.length;
      let best = anchor;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const prefix = mid > 0 ? truncateWords(cur, mid) : '';
        const trial = prefix ? `${prefix} ${anchor}` : anchor;
        if (fitsStrict(trial, maxChars, maxTokens)) {
          best = trial;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      cur = best;
    }
  }
  return cur;
}

function scoreSentence(text, idx, queryFoldedSet) {
  let score = 0;
  let queryHits = 0;
  if (queryFoldedSet.size > 0) {
    for (const t of tokenize(text)) {
      if (queryFoldedSet.has(t.folded)) queryHits += 1;
    }
    score += queryHits * 2.5;
  }
  const hasNum = DATE_OR_NUM_RE.test(text);
  const hasId = IDENTIFIER_RE.test(text);
  const hasProper = PROPER_SPAN_RE.test(text);
  const hasAnchor = HAS_ANCHOR_RE.test(text);
  if (hasNum) score += 1.25;
  if (hasId) score += 1.6;
  if (hasProper) score += 0.9;
  if (hasAnchor) score += 2.0;
  if (FILLER_PREFIX_RE.test(text) && !hasNum && !hasId && queryHits === 0) score -= 0.4;
  if (text.length < 24 && !hasNum && !hasId && queryHits === 0) score -= 0.3;
  score += 0.15 / (1 + idx * 0.25);
  return {
    score,
    hasSignal: queryHits > 0 || hasNum || hasId || hasAnchor || hasProper,
  };
}

/**
 * Deterministically compresses raw text while preserving citations ([source@rev]),
 * evidence handles (ev1_...), numbers, dates, and key entities.
 */
export function compressTextHeadroom(text, opts = {}) {
  const rawText = String(text ?? '');
  const trimmedRaw = rawText.trim();
  if (!trimmedRaw) {
    return {
      text: '',
      stats: {
        enabled: true,
        rawTokens: 0,
        compressedTokens: 0,
        savedTokens: 0,
        savedRatio: 0,
        droppedDuplicates: 0,
        keptSentences: 0,
        totalSentences: 0,
      },
    };
  }

  const dedupe = opts.dedupe !== false;
  const maxTokens = positiveIntOrNull(opts.maxTokens);
  const maxChars = positiveIntOrNull(opts.maxChars);
  const ratio = Number(opts.targetRatio);
  const targetRatio = Number.isFinite(ratio) && ratio > 0 && ratio <= 1 ? ratio : DEFAULT_HEADROOM_OPTS.targetRatio;
  const externalSeen = opts.seenKeys instanceof Set ? opts.seenKeys : null;
  const localSeen = new Set();
  const anchors = extractAnchors(trimmedRaw);
  const queryFoldedSet = new Set(tokenize(opts.query || '').map((t) => t.folded));
  const rawSents = splitSentences(trimmedRaw);
  const totalSentences = rawSents.length || 1;

  const unique = [];
  let droppedDuplicates = 0;
  for (let i = 0; i < rawSents.length; i += 1) {
    const sText = rawSents[i].text.trim();
    if (!sText) continue;
    const key = canonicalSentenceKey(sText);
    if (!key) continue;
    if (dedupe && (localSeen.has(key) || (externalSeen && externalSeen.has(key)))) {
      droppedDuplicates += 1;
      continue;
    }
    localSeen.add(key);
    if (externalSeen) externalSeen.add(key);
    if (BOILERPLATE_ONLY_RE.test(sText) && rawSents.length > 1) continue;
    const { score, hasSignal } = scoreSentence(sText, i, queryFoldedSet);
    unique.push({ text: sText, idx: i, score, hasSignal });
  }

  let chosen = [];
  if (unique.length) {
    const hasExplicitLimit = Boolean(maxTokens || maxChars);
    const ranked = [...unique].sort((a, b) => b.score - a.score || a.idx - b.idx);
    if (hasExplicitLimit) {
      const picked = [];
      let totalChars = 0;
      const charLimit = maxChars ?? (maxTokens * 4);
      for (const cand of ranked) {
        const nextChars = totalChars + (picked.length ? 1 : 0) + cand.text.length;
        if (nextChars <= charLimit && (!maxTokens || Math.ceil(nextChars / 4) <= maxTokens)) {
          picked.push(cand);
          totalChars = nextChars;
        }
      }
      chosen = picked.sort((a, b) => a.idx - b.idx);
    } else if (unique.length > 3) {
      const softMax = Math.max(2, Math.ceil(unique.length * targetRatio));
      const picked = new Set();
      for (const cand of unique) {
        if (cand.hasSignal) picked.add(cand);
      }
      for (const cand of ranked) {
        if (picked.size >= softMax) break;
        picked.add(cand);
      }
      if (!picked.size) picked.add(ranked[0]);
      chosen = [...picked].sort((a, b) => a.idx - b.idx);
    } else {
      chosen = unique;
    }
  }

  let outText = chosen.map((x) => x.text).join(' ').trim();
  if (!outText) {
    const first = rawSents[0]?.text || trimmedRaw;
    outText = (maxChars || maxTokens)
      ? fitTextBinary(first, maxChars, maxTokens)
      : truncateWords(first, 140);
  } else if (!fitsStrict(outText, maxChars, maxTokens)) {
    outText = fitTextBinary(outText, maxChars, maxTokens);
  }
  outText = appendMissingAnchors(outText, anchors, maxChars, maxTokens);

  const rawTokens = estimateTokens(trimmedRaw);
  const compressedTokens = estimateTokens(outText);
  const savedTokens = Math.max(0, rawTokens - compressedTokens);
  return {
    text: outText,
    stats: {
      enabled: true,
      rawTokens,
      compressedTokens,
      savedTokens,
      savedRatio: rawTokens > 0 ? round4(savedTokens / rawTokens) : 0,
      droppedDuplicates,
      keptSentences: chosen.length || (outText ? 1 : 0),
      totalSentences,
    },
  };
}

function extractTrailingIslandBlock(context) {
  if (typeof context !== 'string' || !context) return '';
  const idx = context.lastIndexOf('</evidence>');
  if (idx === -1) return '';
  return context.slice(idx + '</evidence>'.length).replace(/^\r?\n/, '');
}

function recomputeLayerCounts(prevCounts, items) {
  if (!prevCounts || typeof prevCounts !== 'object') return undefined;
  const counts = { L0: 0, L1: 0, L2: 0 };
  for (const it of items) {
    if (it.layer && Object.hasOwn(counts, it.layer)) counts[it.layer] += 1;
  }
  return counts;
}

/**
 * Applies Headroom compression across recall/recallLayered items and rebuilds packed context.
 * Budget caps (maxChars/maxTokens) are verified strictly post-XML-escaping.
 */
export function compressRecallResult(result, opts = {}) {
  if (!result || typeof result !== 'object') return result;
  const norm = normalizeHeadroomOptions(opts) || { ...DEFAULT_HEADROOM_OPTS };
  const items = Array.isArray(result.items) ? result.items : [];
  const framing = String(result.framing || '');
  const trailingIslands = extractTrailingIslandBlock(result.context);
  const includeHandlesInContext = Boolean(opts.includeHandlesInContext)
    || (typeof result.context === 'string' && /<evidence\b[^>]*\bhandle="/.test(result.context));
  const datedLines = Boolean(opts.datedLines);

  if (!items.length) {
    let ctx = String(result.context || '');
    const explicitChars = norm.maxChars;
    const explicitTokens = norm.maxTokens;
    if ((explicitChars || explicitTokens) && !fitsStrict(ctx, explicitChars, explicitTokens)) {
      if (fitsStrict(framing, explicitChars, explicitTokens)) {
        const capChars = explicitChars ? Math.max(0, explicitChars) : Math.max(framing.length, explicitTokens * 4);
        ctx = truncateWords(ctx, capChars);
      }
    }
    const rawTokens = estimateTokens(result.context || '');
    const compressedTokens = estimateTokens(ctx);
    const savedTokens = Math.max(0, rawTokens - compressedTokens);
    return {
      ...result,
      context: ctx,
      usage: {
        ...(result.usage || {}),
        tokens: compressedTokens,
        chars: ctx.length,
        ...(explicitTokens ? { maxTokens: explicitTokens } : {}),
        ...(explicitChars ? { maxChars: explicitChars } : {}),
      },
      headroomStats: {
        enabled: true,
        rawTokens,
        compressedTokens,
        savedTokens,
        savedRatio: rawTokens > 0 ? round4(savedTokens / rawTokens) : 0,
        droppedDuplicates: 0,
        keptSentences: 0,
        totalSentences: 0,
      },
    };
  }

  const seenKeys = norm.dedupe ? new Set() : null;
  let droppedDuplicates = 0;
  let keptSentences = 0;
  let totalSentences = 0;
  let rawItemsTokens = 0;
  const compressedItems = [];

  for (const item of items) {
    const rawItemText = String(item.text ?? '');
    rawItemsTokens += estimateTokens(rawItemText);
    const { text: cText, stats } = compressTextHeadroom(rawItemText, {
      query: opts.query || '',
      dedupe: norm.dedupe,
      targetRatio: norm.targetRatio,
      seenKeys,
    });
    droppedDuplicates += stats.droppedDuplicates;
    keptSentences += stats.keptSentences;
    totalSentences += stats.totalSentences;
    compressedItems.push({ ...item, text: cText });
  }

  const effectiveMaxTokens = norm.maxTokens ?? positiveIntOrNull(result.usage?.maxTokens);
  const effectiveMaxChars = norm.maxChars ?? positiveIntOrNull(result.usage?.maxChars);
  const buildCtx = (list) => framing
    + list.map((it) => formatEvidenceBlock(it, it.text, { layer: it.layer || null, datedLines, includeHandlesInContext })).join('')
    + trailingIslands;

  let packedItems = [...compressedItems];
  let newContext = buildCtx(packedItems);

  while (packedItems.length > 1 && !fitsStrict(newContext, effectiveMaxChars, effectiveMaxTokens)) {
    packedItems.pop();
    newContext = buildCtx(packedItems);
  }

  if (packedItems.length === 1 && !fitsStrict(newContext, effectiveMaxChars, effectiveMaxTokens)) {
    const only = packedItems[0];
    const clean = String(only.text || '');
    let lo = 1;
    let hi = clean.length;
    let best = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const piece = truncateWords(clean, mid);
      const trialCtx = buildCtx([{ ...only, text: piece, truncated: true }]);
      if (fitsStrict(trialCtx, effectiveMaxChars, effectiveMaxTokens)) {
        best = { item: { ...only, text: piece, truncated: piece !== clean || Boolean(only.truncated) }, ctx: trialCtx };
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best) {
      packedItems = [best.item];
      newContext = best.ctx;
    } else if (fitsStrict(framing + trailingIslands, effectiveMaxChars, effectiveMaxTokens)) {
      packedItems = [];
      newContext = framing + trailingIslands;
    }
  }

  const rawTokens = typeof result.context === 'string' && result.context ? estimateTokens(result.context) : rawItemsTokens;
  const compressedTokens = estimateTokens(newContext);
  const savedTokens = Math.max(0, rawTokens - compressedTokens);
  const nextLayerCounts = recomputeLayerCounts(result.layerCounts, packedItems);

  return {
    ...result,
    items: packedItems,
    ...(nextLayerCounts ? { layerCounts: nextLayerCounts } : {}),
    context: newContext,
    truncated: Boolean(result.truncated) || packedItems.length < compressedItems.length || packedItems.some((x) => x.truncated),
    usage: {
      ...(result.usage || {}),
      tokens: compressedTokens,
      chars: newContext.length,
      ...(effectiveMaxTokens ? { maxTokens: effectiveMaxTokens } : {}),
      ...(effectiveMaxChars ? { maxChars: effectiveMaxChars } : {}),
    },
    headroomStats: {
      enabled: true,
      rawTokens,
      compressedTokens,
      savedTokens,
      savedRatio: rawTokens > 0 ? round4(savedTokens / rawTokens) : 0,
      droppedDuplicates,
      keptSentences,
      totalSentences,
    },
  };
}
