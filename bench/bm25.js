// Plain Okapi BM25 baseline for the retrieval benchmark. Diacritic-folded Vietnamese-aware tokens, no abstention.
import { foldedTerms } from '../src/text.js';

export class BM25 {
  /** @param {{k1?: number, b?: number}} [o] */
  constructor({ k1 = 1.2, b = 0.75 } = {}) {
    this.k1 = k1;
    this.b = b;
    this.docs = []; // { id, tf: Map<term, count>, len }
    this.df = new Map();
    this.totalLen = 0;
  }

  add(id, text) {
    const tf = new Map();
    const terms = foldedTerms(text);
    for (const t of terms) tf.set(t, (tf.get(t) || 0) + 1);
    for (const t of tf.keys()) this.df.set(t, (this.df.get(t) || 0) + 1);
    this.docs.push({ id, tf, len: terms.length });
    this.totalLen += terms.length;
    return this;
  }

  idf(term) {
    const n = this.docs.length;
    const df = this.df.get(term) || 0;
    return Math.log(1 + (n - df + 0.5) / (df + 0.5));
  }

  /**
   * Ranks every document; documents with a positive score come first (best first), the rest keep insertion order.
   * The baseline never abstains: it always returns `limit` documents when the corpus has that many.
   */
  search(query, limit = 10) {
    const qTerms = [...new Set(foldedTerms(query))];
    const avg = this.docs.length ? this.totalLen / this.docs.length : 0;
    const scored = this.docs.map((d, i) => {
      let s = 0;
      for (const t of qTerms) {
        const f = d.tf.get(t);
        if (!f) continue;
        const norm = this.k1 * (1 - this.b + this.b * (avg ? d.len / avg : 0));
        s += this.idf(t) * ((f * (this.k1 + 1)) / (f + norm));
      }
      return { id: d.id, score: s, i };
    });
    scored.sort((a, b) => b.score - a.score || a.i - b.i);
    return scored.slice(0, limit).map(({ id, score }) => ({ id, score }));
  }
}
