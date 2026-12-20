const compression = require('compression');

// Mount only on public JSON routes, never auth, admin or media responses.
module.exports = compression({
  threshold: 1024,
  filter: (req, res) => res.statusCode === 200 && compression.filter(req, res),
});
