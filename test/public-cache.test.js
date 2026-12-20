const assert = require('node:assert/strict');
const test = require('node:test');
const { publicCache, catalogWrite } = require('../lib/public-cache');

test('cache isolates databases, filters and pages, and coalesces concurrent loads', async () => {
  const cache = publicCache({});
  let calls = 0;
  const load = async () => ({ value: ++calls });
  const first = ['projects', { page: 1, city: 'A' }];
  assert.deepEqual(await Promise.all([cache.read(first, 120, load), cache.read(first, 120, load)]), [1, 1]);
  assert.equal(await cache.read(['projects', { page: 2, city: 'A' }], 120, load), 2);
  assert.equal(await cache.read(['projects', { page: 1, city: 'B' }], 120, load), 3);
  assert.equal(await publicCache({}).read(first, 120, load), 4);
});

test('cache respects both the TTL and the next scheduled publication', async t => {
  let time = 1000;
  t.mock.method(Date, 'now', () => time);
  const cache = publicCache({});
  let calls = 0;
  const read = () => cache.read(['articles'], 2, () => ({ value: ++calls, nextMs: calls === 1 ? 250 : null }));
  assert.equal(await read(), 1);
  time = 1249;
  assert.equal(await read(), 1);
  time = 1250;
  assert.equal(await read(), 2);
  time = 3250;
  assert.equal(await read(), 3);
});

test('a committed write invalidates even unfinished reads, failures never stick', async () => {
  const db = {}, cache = publicCache(db);
  const read = load => cache.read(['project', 'one'], 300, load);
  const old = Promise.withResolvers();
  const pending = read(() => old.promise);
  await catalogWrite(db, Promise.resolve('updated'));
  await assert.rejects(read(() => { throw new Error('unavailable'); }), /unavailable/);
  assert.equal(await read(() => ({ value: 'new' })), 'new');
  old.resolve({ value: 'old' });
  await pending;
  assert.equal(await read(() => assert.fail('unexpected reload')), 'new');
});

test('cache bounds the number of keys and skips oversized responses', async () => {
  const cache = publicCache({});
  const large = 'a'.repeat(129 * 1024);
  await cache.read(['large'], 300, () => ({ value: large }));
  assert.equal(await cache.read(['large'], 300, () => ({ value: 'small' })), 'small');
  for (let i = 0; i < 200; i++) await cache.read(['key', i], 300, () => ({ value: i }));
  assert.equal(await cache.read(['key', 0], 300, () => ({ value: 'reloaded' })), 'reloaded');
});
