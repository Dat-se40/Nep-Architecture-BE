const assert = require('node:assert/strict');
const { readFile, readdir } = require('node:fs/promises');
const { once } = require('node:events');
const { before, after, test } = require('node:test');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const { PrismaClient } = require('../generated/prisma');
const { PrismaPg } = require('@prisma/adapter-pg');
const { createPublicProjectsRouter, createAdminProjectsRouter } = require('../routes/projects');
const createArticleRouter = require('../routes/articles');
const errorHandler = require('../middleware/error-handler');
const { r2Config } = require('../configuration/r2');

let pg, socket, db, server, base;
const input = { slug: 'test-house', name: 'Nhà thử nghiệm', creatorId: 'studio', type: 'Nhà phố', style: 'Hiện đại', city: 'Hà Nội', area: 180, floors: 2, beds: 3, year: 2025, story: 'Câu chuyện của công trình.' };

before(async () => {
  pg = await PGlite.create();
  // Match Supabase. Prisma's timestamp parameters are interpreted in the session timezone.
  await pg.exec("SET TIME ZONE 'UTC'");
  await pg.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY);');
  for (const name of (await readdir('prisma/migrations')).filter(name => /^\d/.test(name)).sort()) {
    await pg.exec(await readFile(`prisma/migrations/${name}/migration.sql`, 'utf8'));
  }
  socket = new PGLiteSocketServer({ db: pg, host: '127.0.0.1', port: 0, maxConnections: 1 });
  await socket.start();
  db = new PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:postgres@${socket.getServerConn()}/postgres`, max: 1 }, { schema: 'nep' }) });
  await db.creator.create({ data: { id: 'studio', name: 'Studio thử nghiệm', tags: [] } });

  const supabase = { auth: { getUser: async token => token === 'admin' || token === 'member'
    ? { data: { user: { id: token, user_metadata: { role: 'admin' } } }, error: null }
    : { data: null, error: { status: 401 } } } };
  const app = express();
  app.use(express.json());
  app.use('/api', createArticleRouter(db, supabase, async id => id === 'admin' ? 'admin' : 'member'));
  app.use('/api/projects', createPublicProjectsRouter(db));
  app.use('/api/admin', createAdminProjectsRouter(db, supabase, async id => id === 'admin' ? 'admin' : 'member'));
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  await db?.$disconnect();
  await socket?.stop();
  await pg?.close();
});

async function call(path, { method = 'GET', token, body } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}

const post = { slug: 'hien-nha', title: 'Hiên nhà', category: 'Kiến trúc', excerpt: 'Nắng trên hiên', content: '## Hướng nắng\n\nMột góc nhỏ.', coverId: null, status: 'draft' };

test('journal management is admin-only and validates input', async () => {
  for (const [token, code] of [[undefined, 401], ['member', 403]]) {
    for (const [method, suffix] of [['GET', ''], ['GET', '/hien-nha'], ['POST', ''], ['PUT', '/hien-nha'], ['POST', '/hien-nha/unpublish']]) {
      assert.equal((await call('/api/admin/articles' + suffix, { method, token, body: method === 'GET' ? undefined : post })).status, code);
    }
  }
  for (const invalid of [{ slug: 'sân trong' }, { slug: '../x' }, { status: 'published', content: '  ' }, { coverId: '999999' }, { publishedAt: '2026' }]) {
    assert.equal((await call('/api/admin/articles', { method: 'POST', token: 'admin', body: { ...post, ...invalid } })).status, 422);
  }
  assert.equal(await db.article.count(), 0);
});

test('journal drafts stay private until published and can be edited and withdrawn', async () => {
  const path = '/api/admin/articles';
  const detail = path + '/' + post.slug;
  const read = '/api/articles/' + post.slug;
  const create = { method: 'POST', token: 'admin', body: post };
  const update = body => call(detail, { method: 'PUT', token: 'admin', body });
  assert.equal((await call(path, create)).status, 201);
  assert.equal((await call(path, create)).status, 409);
  assert.equal((await call(path, { token: 'admin' })).body.items.length, 1);
  assert.equal((await call(detail, { token: 'admin' })).body.article.content, post.content);
  assert.equal((await call(read)).status, 404);
  assert.deepEqual((await call('/api/articles')).body.items, []);
  const published = { ...post, status: 'published' };
  const result = await update(published);
  assert.equal(result.status, 200);
  assert.ok(result.body.article.publishedAt);
  assert.equal((await call('/api/articles')).body.items[0].title, post.title);
  assert.equal((await call(read)).body.article.content, post.content);
  assert.equal((await update({ ...published, title: 'Góc hiên' })).body.article.publishedAt, result.body.article.publishedAt);
  assert.equal((await call(read)).body.article.title, 'Góc hiên');
  const withdrawn = await call(detail + '/unpublish', { method: 'POST', token: 'admin' });
  assert.equal(withdrawn.body.article.status, 'draft');
  assert.equal(withdrawn.body.article.publishedAt, null);
  assert.equal(withdrawn.body.article.title, 'Góc hiên');
  assert.equal((await call(detail, { token: 'admin' })).body.article.content, post.content);
  assert.equal((await call(read)).status, 404);
  assert.equal((await update(published)).status, 200);
  assert.equal((await update(post)).status, 200);
  assert.equal((await call(read)).status, 404);
  assert.deepEqual((await call('/api/articles')).body.items, []);
});

test('anonymous and ordinary members cannot create projects', async () => {
  assert.equal((await call('/api/admin/projects', { method: 'POST', body: input })).status, 401);
  assert.equal((await call('/api/admin/projects', { method: 'POST', token: 'member', body: input })).status, 403);
  assert.equal(await db.project.count(), 0);
});

test('draft creation, publishing, editing and archiving work through Prisma', async () => {
  const created = await call('/api/admin/projects', { method: 'POST', token: 'admin', body: input });
  assert.equal(created.status, 201);
  assert.equal(created.body.project.status, 'draft');
  assert.equal(created.body.project.area, 180);
  assert.equal((await call('/api/projects/test-house')).status, 404);
  assert.equal((await call('/api/projects')).body.total, 0);

  const published = await call('/api/admin/projects/test-house', { method: 'PATCH', token: 'admin', body: { status: 'published' } });
  assert.equal(published.status, 200);
  assert.ok(published.body.project.publishedAt);
  assert.equal((await call('/api/projects/test-house')).status, 200);
  assert.equal((await call('/api/projects')).body.total, 1);

  const edited = await call('/api/admin/projects/test-house', { method: 'PATCH', token: 'admin', body: { name: 'Nhà đã cập nhật', beds: 0, area: null } });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.project.beds, 0);
  assert.equal(edited.body.project.area, null);
  assert.equal((await call('/api/projects/test-house')).body.project.name, 'Nhà đã cập nhật');
  assert.equal((await call('/api/projects')).body.items[0].area, null);

  const archived = await call('/api/admin/projects/test-house', { method: 'DELETE', token: 'admin' });
  assert.equal(archived.status, 200);
  assert.equal(archived.body.project.status, 'archived');
  assert.equal((await call('/api/projects/test-house')).status, 404);
  assert.equal((await call('/api/admin/projects/test-house', { token: 'admin' })).status, 200);
  assert.equal((await call('/api/admin/projects/test-house', { method: 'DELETE', token: 'admin' })).status, 200);
});

test('filters, totals, deterministic pagination and publication dates agree', async () => {
  const past = new Date(Date.now() - 86400000);
  const future = new Date(Date.now() + 86400000);
  for (const [slug, area, status, publishedAt] of [
    ['alpha', 100, 'published', past], ['beta', 180, 'published', past],
    ['gamma', 320, 'published', past], ['future', 190, 'published', future], ['private', 200, 'draft', null],
  ]) {
    await db.project.create({ data: { ...input, slug, name: slug, area, status, publishedAt } });
  }
  const first = await call('/api/projects?pageSize=2');
  assert.equal(first.body.total, 3);
  assert.deepEqual(first.body.items.map(p => p.slug), ['alpha', 'beta']);
  const second = await call('/api/projects?pageSize=2&page=2');
  assert.deepEqual(second.body.items.map(p => p.slug), ['gamma']);
  assert.equal((await call('/api/projects?area=medium')).body.total, 1);
  assert.equal((await call('/api/projects?minArea=150&maxArea=250')).body.total, 1);
  assert.equal((await call('/api/projects?q=STUDIO')).body.total, 3);
  assert.equal((await call('/api/projects?q=' + encodeURIComponent("O'Brien"))).body.total, 0);
  assert.equal((await call('/api/projects?area=small&creatorId=studio&sort=name')).body.items[0].slug, 'alpha');
  assert.equal((await call('/api/projects?area=large&creatorId=studio&sort=name')).body.items[0].slug, 'gamma');
  const beyond = await call('/api/projects?page=12&pageSize=2');
  assert.deepEqual(beyond.body, { items: [], total: 3, page: 12, pageSize: 2, totalPages: 2 });
  const emptyFilters = await call('/api/projects?q=&type=&style=&city=&area=&minArea=&maxArea=&sort=&page=&pageSize=');
  assert.equal(emptyFilters.status, 200);
  assert.equal(emptyFilters.body.total, 3);
  assert.equal((await call('/api/projects?city=H%C3%A0%20N%E1%BB%99i&sort=area')).body.items[0].slug, 'alpha');
  assert.equal((await call('/api/projects/future')).status, 404);
  assert.equal((await call('/api/projects/private')).status, 404);
  const filters = await call('/api/projects/filters');
  assert.deepEqual(filters.body.types, ['Nhà phố']);
  const collections = await call('/api/projects/collections/summary');
  assert.equal(collections.status, 200);
  assert.deepEqual(collections.body.types, [{ value: 'Nhà phố', count: 3, coverUrl: null }]);
  assert.equal(collections.body.styles.reduce((sum, group) => sum + group.count, 0), 3);
  assert.equal((await call('/api/admin/projects?status=draft', { token: 'admin' })).body.total, 1);
});

test('invalid payloads and attempts to control server-owned fields are rejected', async () => {
  for (const body of [{ ...input, slug: 'another', area: -1 }, { ...input, slug: 'another', imageIds: ['abc'] }, { ...input, slug: 'another', userId: 'victim' }, { ...input, slug: 'another', imageIds: ['99999999999999999999999'] }]) {
    assert.equal((await call('/api/admin/projects', { method: 'POST', token: 'admin', body })).status, 422);
  }
  for (const query of ['page=0', 'pageSize=999', 'minArea=300&maxArea=100', 'status=draft', 'sort=sql']) {
    assert.equal((await call('/api/projects?' + query)).status, 422);
  }
  assert.equal((await call('/api/admin/projects/alpha', { method: 'PATCH', token: 'admin', body: { slug: 'changed' } })).status, 422);
  assert.equal((await call('/api/admin/projects/missing', { method: 'PATCH', token: 'admin', body: { name: 'Missing' } })).status, 404);
  assert.equal((await call('/api/admin/projects', { method: 'POST', token: 'admin', body: { ...input, slug: 'alpha' } })).status, 409);
});

test('creator selection and gallery order are validated and changed atomically', async () => {
  const creator = await call('/api/admin/creators', { method: 'POST', token: 'admin', body: { id: 'new-studio', name: 'Người thiết kế mới' } });
  assert.equal(creator.status, 201);
  const images = await Promise.all(['one', 'two'].map(key => db.image.create({ data: { bucket: r2Config().bucket, objectKey: key, mime: 'image/webp', bytes: 10n } })));
  const ids = images.map(image => image.id.toString());
  let result = await call('/api/admin/projects', { method: 'POST', token: 'admin', body: { ...input, slug: 'gallery', creatorId: 'new-studio', imageIds: ids } });
  assert.equal(result.status, 201);
  assert.deepEqual(result.body.project.images.map(image => image.id), ids);
  result = await call('/api/admin/projects/gallery', { method: 'PATCH', token: 'admin', body: { imageIds: ids.toReversed() } });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.project.images.map(image => image.id), ids.toReversed());
  assert.equal((await call('/api/admin/projects/gallery', { method: 'PATCH', token: 'admin', body: { name: 'Do not save', imageIds: ['99999'] } })).status, 400);
  assert.equal((await db.project.findUnique({ where: { slug: 'gallery' } })).name, input.name);
  assert.equal((await call('/api/admin/projects/gallery', { method: 'PATCH', token: 'admin', body: { creatorId: 'unknown' } })).status, 400);
  const options = await call('/api/admin/projects/options', { token: 'admin' });
  assert.equal(options.status, 200);
  assert.equal(options.body.creators.length, 2);
});

test('bulk import shares media, preserves order, blocks repeated uploads and rolls back bad posts', async t => {
  const { publish } = require('../scripts/import-content');
  const old = process.env.R2_PUBLIC_BASE_URL;
  process.env.R2_PUBLIC_BASE_URL = 'https://images.example.org';
  t.after(() => { if (old) process.env.R2_PUBLIC_BASE_URL = old; else delete process.env.R2_PUBLIC_BASE_URL; });
  const calls = [];
  const client = { send: async cmd => { calls.push(cmd.constructor.name); } };
  const tinyWebp = await require('sharp')({ create: { width: 2, height: 2, channels: 3, background: '#fff' } }).webp().toBuffer();
  const batch = {
    creator: { id: 'import-studio', name: 'Import Studio', tags: ['Kiến trúc'], websiteUrl: 'https://example.org/' },
    project: { ...input, creatorId: 'import-studio', slug: 'import-home', status: 'published' },
    images: ['2.jpg', '1.jpg'].map(name => ({ name, bytes: tinyWebp, metadata: { alt: name } })),
    duplicates: new Map([['3.jpg', '1.jpg']]),
    posts: [{ slug: 'san-trong', title: 'Sân trong', category: 'Nhà', excerpt: 'Nhà nhỏ', cover: '4.jpg', content: '![Hiên]({{image:2.jpg}})' }],
  };
  await assert.rejects(publish(batch, db, client), /Thiếu ảnh/);
  assert.deepEqual(calls, ['PutObjectCommand', 'PutObjectCommand', 'DeleteObjectCommand', 'DeleteObjectCommand']);
  assert.equal(await db.project.count({ where: { slug: batch.project.slug } }), 0);
  assert.equal(await db.creator.count({ where: { id: batch.creator.id } }), 0);
  batch.posts[0].cover = '3.jpg';
  await publish(batch, db, client);
  const studio = await db.creator.findUnique({ where: { id: batch.creator.id } });
  assert.deepEqual(studio.tags, batch.creator.tags);
  assert.equal(studio.websiteUrl, batch.creator.websiteUrl);
  const project = (await call('/api/projects/import-home')).body.project;
  const article = (await call('/api/articles/san-trong')).body.article;
  assert.equal(article.coverId, project.images[1].id);
  assert.equal(article.content, '![Hiên](' + project.images[0].url + ')');
  await assert.rejects(publish(batch, db, client), /cùng slug/);
  assert.equal(calls.length, 6);
});

test('public cards keep the cover but the full story and ordered gallery load only on detail', async () => {
  const slug = 'card-example';
  const images = await Promise.all(['first', 'last'].map(objectKey => db.image.create({
    data: { bucket: r2Config().bucket, objectKey, mime: 'image/webp', bytes: 3n },
  })));
  const imageIds = images.map(i => i.id.toString());
  const path = '/api/admin/projects/' + slug;
  const create = await call('/api/admin/projects', {
    method: 'POST', token: 'admin', body: { ...input, slug, name: 'Card Example', status: 'published', imageIds },
  });
  assert.equal(create.status, 201);
  const list = () => call('/api/projects?q=Card%20Example');
  const [card] = (await list()).body.items;
  const { project } = (await call('/api/projects/' + slug)).body;
  assert.equal(card.coverUrl, project.coverUrl);
  assert.equal('story' in card || 'images' in card, false);
  assert.equal(project.story, input.story);
  assert.deepEqual(project.images.map(i => i.id), imageIds);
  assert.equal((await call('/api/admin/projects?q=Card%20Example', { token: 'admin' })).body.items[0].story, input.story);
  await call(path, { method: 'DELETE', token: 'admin' });
  assert.equal((await list()).body.total, 0);
  assert.equal((await call('/api/projects/' + slug)).status, 404);
});

test('large public JSON supports gzip, Brotli and identity with identical results', async () => {
  const article = { ...post, slug: 'compression-test', status: 'published', content: 'Nép. '.repeat(300) };
  assert.equal((await call('/api/admin/articles', { method: 'POST', token: 'admin', body: article })).status, 201);
  const path = base + '/api/articles/' + article.slug;
  const read = encoding => fetch(path, { headers: { 'Accept-Encoding': encoding } });
  const plain = await read('identity');
  assert.equal(plain.headers.get('content-encoding'), null);
  const data = await plain.json();
  for (const encoding of ['gzip', 'br']) {
    const response = await read(encoding);
    assert.equal(response.headers.get('content-encoding'), encoding);
    assert.match(response.headers.get('vary'), /Accept-Encoding/i);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), data);
  }
  const admin = await fetch(base + '/api/admin/articles/' + article.slug, { headers: { Authorization: 'Bearer admin', 'Accept-Encoding': 'gzip' } });
  assert.equal(admin.headers.get('content-encoding'), null);
});

test('public aggregates bound cache lifetime to the next scheduled project even for an empty page', async () => {
  const reads = require('../services/public-projects');
  const scheduled = { ...input, slug: 'scheduled-card', status: 'published', publishedAt: new Date(Date.now() + 60000).toISOString() };
  assert.equal((await call('/api/admin/projects', { method: 'POST', token: 'admin', body: scheduled })).status, 201);
  const empty = await reads.list(db, { page: 1, pageSize: 3, q: 'no-results' });
  assert.deepEqual(empty.value.items, []);
  for (const result of [empty, await reads.filters(db), await reads.collections(db)]) {
    assert.ok(result.nextMs > 0 && result.nextMs <= 61000, String(result.nextMs));
  }
  assert.equal((await call('/api/projects/' + scheduled.slug)).status, 404);
});

test('admin search folds Vietnamese before filtering, counting and paging', async () => {
  await db.creator.create({ data: { id: 'vietnamese', name: 'Đặng Đạt', tags: [] } });
  for (const slug of ['search-a', 'search-b']) {
    await db.project.create({ data: { ...input, slug, name: 'Đồi nắng', city: 'Buôn Ma Thuột',
      creatorId: 'vietnamese', status: 'draft' } });
  }
  const search = async (q, filters = '') => {
    const result = await call('/api/admin/projects?q=' + encodeURIComponent(q) + filters, { token: 'admin' });
    assert.equal(result.status, 200);
    return result.body;
  };
  for (const q of ['buon ma thuot', 'Buôn Ma Thuột', 'DOI NANG', 'dang dat', 'ĐẶNG ĐẠT']) {
    const page = await search(q, '&page=2&pageSize=1&status=draft');
    assert.equal(page.total, 2);
    assert.deepEqual(page.items.map(row => row.slug), ['search-b']);
  }
  assert.equal((await search('dang dat', '&status=published')).total, 0);
  assert.equal((await search('doi nang', '&page=3&pageSize=1')).total, 2);
  assert.equal((await search("O'Brien")).total, 0);
});
