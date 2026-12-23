// Per-process throttling; database constraints enforce cross-process uniqueness.
module.exports = function userRateLimit({ limit = 10, windowMs = 600000, keyFor = req => req.user.id } = {}) {
  const entries = new Map();
  return (req, res, next) => {
    const now = Date.now();
    for (const [key, entry] of entries) if (entry.until <= now) entries.delete(key);
    const key = keyFor(req);
    let entry = entries.get(key);
    if (!entry) {
      if (entries.size >= 10000) return res.status(503).json({ error: 'Vui lòng thử lại sau.', code: 'SERVICE_UNAVAILABLE' });
      entry = { count: 0, until: now + windowMs };
      entries.set(key, entry);
    }
    if (++entry.count > limit) {
      res.set('Retry-After', String(Math.ceil((entry.until - now) / 1000)));
      return res.status(429).json({ error: 'Quá nhiều yêu cầu. Vui lòng thử lại sau.', code: 'RATE_LIMITED' });
    }
    next();
  };
};
