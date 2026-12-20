// One cache per database client. Only public catalogue reads belong here.
const caches = new WeakMap();
const MAX_ENTRIES = 192;
const MAX_ENTRY_BYTES = 128 * 1024;

function publicCache(db) {
  if (caches.has(db)) return caches.get(db);
  const entries = new Map();

  async function read(parts, seconds, load) {
    const key = JSON.stringify(parts);
    const start = Date.now();
    const hit = entries.get(key);
    if (hit && start < hit.until) {
      entries.delete(key);
      entries.set(key, hit);
      return hit.result;
    }

    // Insert before awaiting, so concurrent requests share one query. Never reinsert
    // an entry after a write invalidates it while that query is running.
    const entry = { until: start + seconds * 1000 };
    const discard = () => { if (entries.get(key) === entry) entries.delete(key); };
    entry.result = Promise.resolve().then(load).then(({ value, nextMs }) => {
      if (nextMs != null) entry.until = Math.min(entry.until, start + nextMs);
      if (entry.until <= Date.now() || Buffer.byteLength(JSON.stringify(value)) > MAX_ENTRY_BYTES) discard();
      return value;
    }).catch(error => { discard(); throw error; });
    entries.set(key, entry);
    if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
    return entry.result;
  }

  const cache = { read, clear: () => entries.clear() };
  caches.set(db, cache);
  return cache;
}

async function catalogWrite(db, operation) {
  const result = await operation;
  publicCache(db).clear();
  return result;
}

module.exports = { publicCache, catalogWrite };
