// Small LRU Map with an entry cap and an optional byte budget. Drop-in for the Map calls the engine uses on its big caches.
// The most recently used entry is never evicted by the byte budget, so one oversized value still gets cached.

export class BoundedCache {
  /**
   * @param {object} o
   * @param {number} [o.maxEntries=Infinity]
   * @param {number} [o.maxBytes=Infinity] total of sizeOf(value) over all entries
   * @param {(value:any)=>number} [o.sizeOf] bytes of one value; required to enforce maxBytes
   */
  constructor({ maxEntries = Infinity, maxBytes = Infinity, sizeOf = () => 0 } = {}) {
    this.maxEntries = maxEntries >= 1 ? Math.floor(maxEntries) : Infinity;
    this.maxBytes = maxBytes > 0 ? maxBytes : Infinity;
    this.sizeOf = sizeOf;
    this._map = new Map(); // key -> { value, bytes }; insertion order = recency (oldest first)
    this.bytes = 0;
    this.evictions = 0;
  }

  get size() { return this._map.size; }

  has(key) { return this._map.has(key); }

  get(key) {
    const hit = this._map.get(key);
    if (hit === undefined) return undefined;
    this._map.delete(key);
    this._map.set(key, hit);
    return hit.value;
  }

  set(key, value) {
    const old = this._map.get(key);
    if (old) { this.bytes -= old.bytes; this._map.delete(key); }
    const bytes = Math.max(0, Number(this.sizeOf(value)) || 0);
    this._map.set(key, { value, bytes });
    this.bytes += bytes;
    this._evict();
    return this;
  }

  delete(key) {
    const old = this._map.get(key);
    if (!old) return false;
    this.bytes -= old.bytes;
    return this._map.delete(key);
  }

  clear() { this._map.clear(); this.bytes = 0; }

  keys() { return this._map.keys(); }

  _evict() {
    while (this._map.size > 1 && (this._map.size > this.maxEntries || this.bytes > this.maxBytes)) {
      const oldest = this._map.keys().next().value;
      this.bytes -= this._map.get(oldest).bytes;
      this._map.delete(oldest);
      this.evictions += 1;
    }
  }
}

/** Positive number from an env-style value, else the fallback. */
export function positiveNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
