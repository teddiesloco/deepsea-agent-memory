// LoCoMo (snap-research/locomo, CC BY-NC 4.0) loader. The dataset is downloaded to a local cache and never committed.
// Each dialog turn becomes one document (id = dia_id) in a per-conversation scope; category 5 (adversarial) is unanswerable.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const LOCOMO_URL = 'https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json';
export const LOCOMO_SHA256 = '79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4';
export const LOCOMO_CATEGORIES = { 1: 'multi_hop', 2: 'temporal', 3: 'open_domain', 4: 'single_hop', 5: 'adversarial' };

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

export function cacheDir() {
  return process.env.DEEPSEA_BENCH_CACHE || join(homedir(), '.cache', 'deepsea-bench');
}

/** "1:56 pm on 8 May, 2023" -> "2023-05-08" (falls back to the raw string). */
export function sessionDate(raw) {
  const m = /(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})/.exec(String(raw || ''));
  if (!m) return String(raw || '').trim();
  const mon = MONTHS.indexOf(m[2].toLowerCase());
  if (mon < 0) return String(raw).trim();
  return `${m[3]}-${String(mon + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

/** Returns the dataset bytes from `file`, or from the cache, downloading and verifying when missing. */
export async function loadLocomoBytes({ file, download = true } = {}) {
  let buf;
  if (file) {
    buf = readFileSync(file);
  } else {
    const path = join(cacheDir(), 'locomo10.json');
    if (existsSync(path)) {
      buf = readFileSync(path);
    } else {
      if (!download) throw new Error(`LoCoMo not cached at ${path}; pass --locomo-file or allow download`);
      const res = await fetch(LOCOMO_URL);
      if (!res.ok) throw new Error(`LoCoMo download failed: HTTP ${res.status}`);
      buf = Buffer.from(await res.arrayBuffer());
      if (sha256(buf) !== LOCOMO_SHA256) throw new Error('LoCoMo checksum mismatch after download');
      mkdirSync(cacheDir(), { recursive: true });
      writeFileSync(path, buf);
    }
  }
  const got = sha256(buf);
  if (got !== LOCOMO_SHA256) throw new Error(`LoCoMo checksum mismatch: ${got}`);
  return buf;
}

/** Turns the parsed dataset into a benchmark suite. `limit` caps questions per conversation. */
export function locomoSuite(data, { limit } = {}) {
  const scopes = [];
  let dropped = 0;
  for (const conv of data) {
    const c = conv.conversation;
    const documents = [];
    const keys = Object.keys(c).filter((k) => /^session_\d+$/.test(k)).sort((a, b) => Number(a.split('_')[1]) - Number(b.split('_')[1]));
    for (const k of keys) {
      const date = sessionDate(c[`${k}_date_time`]);
      for (const turn of c[k] || []) {
        let text = `[${date}] ${turn.speaker}: ${turn.text}`;
        if (turn.blip_caption) text += ` (shares a photo: ${turn.blip_caption})`;
        documents.push({ id: turn.dia_id, text });
      }
    }
    const ids = new Set(documents.map((d) => d.id));
    let questions = (conv.qa || []).map((qa, i) => {
      const answerable = qa.category !== 5;
      return {
        id: `${conv.sample_id}-q${i + 1}`,
        category: LOCOMO_CATEGORIES[qa.category] || `cat${qa.category}`,
        question: qa.question,
        // Some evidence entries are malformed in the source data; keep only ids that exist as turns.
        gold: answerable ? (qa.evidence || []).flatMap((e) => String(e).split(/[;,]\s*/)).map((e) => e.trim()).filter((e) => ids.has(e)) : [],
        answerable,
      };
    });
    // Answerable questions whose evidence does not resolve to any turn cannot be scored; drop them.
    const kept = questions.filter((q) => !q.answerable || q.gold.length);
    dropped += questions.length - kept.length;
    questions = kept;
    if (limit) questions = questions.slice(0, limit);
    scopes.push({ scopeId: `locomo-${conv.sample_id}`, documents, questions });
  }
  return { name: 'locomo10', scopes, notes: dropped ? [`${dropped} answerable questions dropped: their evidence ids do not match any dialog turn`] : [] };
}
