const assert = require('node:assert/strict');
const { readFile, readdir } = require('node:fs/promises');
const { once } = require('node:events');
const { before, after, test } = require('node:test');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const { PrismaClient } = require('../generated/prisma');
const { PrismaPg } = require('@prisma/adapter-pg');
const createDesignerRouters = require('../routes/designer');
const createAuthRouter = require('../routes/auth');
const { createPublicProjectsRouter, createAdminProjectsRouter } = require('../routes/projects');
const { createRoleResolver } = require('../services/admin-access');
const { uploadPrivateImage, readObject } = require('../services/designer-media');
const { publicImageUrl, isPrivateStorageConfigured } = require('../configuration/r2');
const errorHandler = require('../middleware/error-handler');
const sharp = require('sharp');

const ids = { admin: '10000000-0000-4000-a000-000000000001', owner: '10000000-0000-4000-a000-000000000002',
  other: '10000000-0000-4000-a000-000000000003', member: '10000000-0000-4000-a000-000000000004',
  rejected: '10000000-0000-4000-a000-000000000005', throttled: '10000000-0000-4000-a000-000000000006' };
const application = { applicantName: 'Người đăng ký', displayName: 'Studio thử nghiệm', email: 'private@example.com',
  kind: 'studio', city: 'Huế', specialties: ['Nhà ở'], description: 'Một studio chuyên thiết kế không gian sống bền vững.',
  experience: '5 năm', portfolioUrl: 'https://portfolio.example.com', websiteUrl: null, motivation: 'Muốn chia sẻ các công trình với cộng đồng.' };
let pg, socket, db, server, base, resolveRole, ownerAsset, otherAsset, projectId, requestId, creatorId;
let readCount = 0;
let privatePutCount = 0;

before(async () => {
  process.env.R2_PRIVATE_MEDIA_BUCKET = 'private-test';
  process.env.R2_PRIVATE_MEDIA_PREFIX = 'designer';
  process.env.R2_DESIGNER_MEDIA_ALLOW_SHARED_BUCKET = 'false';
  process.env.R2_MEDIA_BUCKET = 'public-test';
  process.env.R2_ACCOUNT_ID = 'test-account';
  process.env.R2_ACCESS_KEY_ID = 'test-key';
  process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
  process.env.API_PUBLIC_URL = '';
  pg = await PGlite.create();
  await pg.exec("SET TIME ZONE 'UTC'");
  await pg.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE nep_api; CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY);');
  await pg.exec(await readFile('prisma/migrations/20261110000000_init_nep/migration.sql', 'utf8'));
  // Simulate a deployed database containing legacy Creator and role data.
  await pg.exec(`INSERT INTO auth.users(id) VALUES ('${ids.member}');
    INSERT INTO nep.profiles(id, display_name, terms_version, terms_accepted_at, role) VALUES ('${ids.member}', 'Legacy', 'v1', now(), 'editor');
    INSERT INTO nep.creators(id, name, tags) VALUES ('legacy-studio', 'Legacy studio', ARRAY['Legacy']);`);
  for (const name of (await readdir('prisma/migrations')).filter(name => /^\d/.test(name) && name !== '20261110000000_init_nep').sort()) {
    await pg.exec(await readFile(`prisma/migrations/${name}/migration.sql`, 'utf8'));
  }
  socket = new PGLiteSocketServer({ db: pg, host: '127.0.0.1', port: 0, maxConnections: 1 });
  await socket.start();
  db = new PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:postgres@${socket.getServerConn()}/postgres`, max: 1 }, { schema: 'nep' }) });
  for (const id of Object.values(ids).filter(id => id !== ids.member)) await db.$executeRaw`INSERT INTO auth.users(id) VALUES (${id}::uuid)`;
  resolveRole = createRoleResolver(db, { projectUrl: 'https://auth.example.com', secretKey: 'test-secret', fetchImpl: async () => Response.json([ids.admin]) });
  const supabase = { auth: { getUser: async token => ids[token]
    ? { data: { user: { id: ids[token], email: `${token}@example.com`, user_metadata: { role: 'admin' } } }, error: null }
    : { data: null, error: { status: 401 } } } };
  const routes = createDesignerRouters(db, supabase, resolveRole, {
    readObject: async () => { readCount++; return { buffer: Buffer.from('test-image'), mime: 'image/webp' }; },
    uploadPrivateImage: (...args) => uploadPrivateImage(...args, { send: async command => { if (command.constructor.name === 'PutObjectCommand') privatePutCount++; } }),
  });
  const app = express(); app.use(express.json());
  app.use('/api/auth', createAuthRouter(supabase, resolveRole, { db }));
  app.use('/api/contact-messages', routes.contactMessages);
  app.use('/api/designer-applications', routes.applications);
  app.use('/api/designers', routes.designers);
  app.use('/api/designer', routes.workspace);
  app.use('/api/media', routes.publicMedia);
  app.use('/api/admin', routes.administration);
  app.use('/api/admin', createAdminProjectsRouter(db, supabase, resolveRole));
  app.use('/api/projects', createPublicProjectsRouter(db));
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); base = `http://127.0.0.1:${server.address().port}`;
}, { timeout: 120000 });

after(async () => {
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  await db?.$disconnect(); await socket?.stop(); await pg?.close();
});

async function call(path, { token, method = 'GET', body } = {}) {
  const response = await fetch(base + path, { method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, headers: response.headers,
    body: response.headers.get('content-type')?.includes('application/json') ? await response.json() : await response.text() };
}
async function post(path, token, body) { return call(path, { method: 'POST', token, body }); }
async function applyAndApprove(token) {
  const applied = await post('/api/designer-applications', token, application);
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const approved = await post(`/api/admin/designer-applications/${applied.body.application.id}/approve`, 'admin');
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  return approved.body.application;
}
async function asset(token) {
  return db.designerAsset.create({ data: { authUserId: ids[token], bucket: 'private-test', objectKey: `${token}/private.webp`, bytes: 10n, mime: 'image/webp' } });
}

test('migration preserves legacy Creator and role data without granting Designer', async () => {
  const legacy = await db.creator.findUnique({ where: { id: 'legacy-studio' } });
  assert.equal(legacy.authUserId, null); assert.deepEqual(legacy.tags, ['Legacy']);
  assert.equal((await db.profile.findUnique({ where: { id: ids.member } })).role, 'editor');
  assert.equal(await resolveRole(ids.member), 'member');
  await db.profile.update({ where: { id: ids.member }, data: { role: 'designer' } });
  assert.equal(await resolveRole(ids.member), 'member');
  assert.equal((await call('/api/auth/me', { token: 'member' })).body.user.role, 'member');
  assert.equal((await post('/api/designer/projects', undefined, { slug: 'denied' })).status, 401);
  assert.equal((await post('/api/designer/projects', 'member', { slug: 'denied' })).status, 403);
  assert.equal((await call('/api/admin/designer-applications', { token: 'member' })).status, 403);
});

test('account edits survive new reads and cannot change identity, consent, permissions or another profile', async () => {
  const edit = (token, body) => call('/api/auth/profile', { method: 'PATCH', token, body });
  const me = async token => (await call('/api/auth/me', { token })).body.user;
  assert.equal((await edit(undefined, { name: 'Test' })).status, 401);
  for (const body of [{}, { name: ' ' }, { name: 'X'.repeat(61) }, { bio: 'Y'.repeat(301) },
    { name: 'Test', id: ids.member }, { bio: 'Test', role: 'admin' }, { termsVersion: 'v2' }]) {
    assert.equal((await edit('admin', body)).status, 422);
  }
  assert.deepEqual((await me('admin')).profile, { name: 'admin', bio: '', persisted: false });
  assert.equal(await db.profile.findUnique({ where: { id: ids.admin } }), null);
  const first = await edit('admin', { bio: '  Tôi yêu kiến trúc.  ' });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  assert.deepEqual(first.body, { id: ids.admin, profile: { name: 'admin', bio: 'Tôi yêu kiến trúc.', persisted: true } });
  assert.equal((await edit('admin', { name: '  Minh  ' })).status, 200);
  assert.deepEqual((await me('admin')).profile, { name: 'Minh', bio: 'Tôi yêu kiến trúc.', persisted: true });
  assert.equal((await me('admin')).role, 'admin');
  assert.equal((await db.profile.findUnique({ where: { id: ids.admin } })).termsAcceptedAt, null);
  assert.deepEqual((await edit('admin', { bio: '' })).body.profile, { name: 'Minh', bio: '', persisted: true });
  const old = { name: 'Hà', bio: 'Hồ sơ cũ' };
  assert.deepEqual((await post('/api/auth/profile', 'other', old)).body.profile, { ...old, persisted: true });
  assert.equal((await post('/api/auth/profile', 'admin', old)).body.profile.name, 'Minh');
  const original = await db.profile.findUnique({ where: { id: ids.member } });
  assert.equal(original.displayName, 'Legacy');
  assert.equal((await edit('member', { name: 'An' })).status, 200);
  assert.deepEqual(await db.profile.findUnique({ where: { id: ids.member } }), { ...original, displayName: 'An' });
});

test('applications validate, prevent duplicate active records and expose only own history', async () => {
  const invalid = await post('/api/designer-applications', 'owner', { ...application, role: 'designer' });
  assert.equal(invalid.status, 422); assert.equal(invalid.body.code, 'VALIDATION_ERROR'); assert.ok(invalid.body.fields._form);
  const results = await Promise.all([post('/api/designer-applications', 'owner', application), post('/api/designer-applications', 'owner', application)]);
  assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
  const pending = results.find(result => result.status === 201).body.application;
  assert.equal(await resolveRole(ids.owner), 'member');
  assert.equal((await call('/api/designer-applications/me', { token: 'owner' })).body.total, 1);
  assert.equal((await call('/api/designer-applications/me', { token: 'other' })).body.total, 0);
  assert.equal((await call(`/api/admin/designer-applications/${pending.id}`, { token: 'owner' })).status, 403);
  assert.equal((await post(`/api/admin/designer-applications/${pending.id}/reject`, 'admin', { reason: ' ' })).status, 422);
  const rejected = await post(`/api/admin/designer-applications/${pending.id}/reject`, 'admin', { reason: 'Bổ sung portfolio.' });
  assert.equal(rejected.status, 200); assert.equal(rejected.body.application.reviewReason, 'Bổ sung portfolio.');
  assert.equal((await post(`/api/admin/designer-applications/${pending.id}/approve`, 'admin')).status, 409);
  assert.equal((await post(`/api/admin/designer-applications/${pending.id}/reject`, 'admin', { reason: 'Bổ sung portfolio.' })).status, 200);
});

test('resubmission and approval grant server role once and do not claim editorial Creators', async () => {
  const approved = await applyAndApprove('owner'); creatorId = approved.creatorId;
  assert.equal((await post(`/api/admin/designer-applications/${approved.id}/approve`, 'admin')).status, 200);
  assert.equal(await db.creator.count({ where: { authUserId: ids.owner } }), 1);
  assert.notEqual(creatorId, 'legacy-studio');
  assert.equal(creatorId.includes(ids.owner), false);
  assert.equal(await resolveRole(ids.owner), 'designer');
  assert.equal((await call('/api/auth/me', { token: 'owner' })).body.user.role, 'designer');
  assert.equal((await post('/api/designer-applications', 'owner', application)).status, 409);
  assert.equal((await call('/api/designer-applications/me', { token: 'owner' })).body.total, 2);
  await applyAndApprove('other');
  ownerAsset = await asset('owner'); otherAsset = await asset('other');
});

test('profile APIs persist public fields and require explicit contact consent', async () => {
  assert.equal((await call('/api/designers/me', { token: 'member' })).status, 403);
  let publicProfile = await call(`/api/designers/${creatorId}`);
  assert.equal(publicProfile.status, 200); assert.equal(publicProfile.body.designer.contactEmail, undefined);
  let saved = await call('/api/designers/me', { method: 'PATCH', token: 'owner', body: { bio: 'Thiết kế không gian sống.', specialties: ['Nhà ở'], publicContact: { email: true }, avatarAssetId: ownerAsset.id } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.designer.bio, 'Thiết kế không gian sống.');
  publicProfile = await call(`/api/designers/${creatorId}`);
  assert.equal(publicProfile.body.designer.contactEmail, application.email);
  assert.equal(Object.hasOwn(publicProfile.body.designer, 'authUserId'), false);
  assert.equal((await call('/api/designers/me', { method: 'PATCH', token: 'owner', body: { coverAssetId: otherAsset.id } })).status, 404);
  assert.equal((await call('/api/designers/me', { method: 'PATCH', token: 'owner', body: { socials: { instagram: 'javascript:alert(1)' } } })).status, 422);
  saved = await call('/api/designers/me', { method: 'PATCH', token: 'owner', body: { publicContact: { email: false }, avatarAssetId: null } });
  assert.equal(saved.status, 200);
  assert.equal((await call(`/api/designers/${creatorId}`)).body.designer.contactEmail, undefined);
});

test('private drafts enforce ownership, asset ownership and server-controlled fields', async () => {
  assert.equal((await post('/api/designer/projects', 'owner', { slug: 'spoofed', creatorId: 'legacy-studio', status: 'published' })).status, 422);
  assert.equal((await post('/api/designer/projects', 'owner', { slug: 'foreign-assets', imageIds: [otherAsset.id] })).status, 422);
  const created = await post('/api/designer/projects', 'owner', { slug: 'designer-house' });
  assert.equal(created.status, 201, JSON.stringify(created.body)); projectId = created.body.project.id;
  assert.equal((await post(`/api/designer/projects/${projectId}/publish-requests`, 'owner')).status, 422);
  assert.equal((await call(`/api/designer/projects/${projectId}`, { token: 'other' })).status, 404);
  assert.equal((await call(`/api/designer/projects/${projectId}`, { method: 'PATCH', token: 'other', body: { name: 'Stolen' } })).status, 404);
  assert.equal((await post(`/api/designer/projects/${projectId}/unpublish`, 'other')).status, 404);
  assert.equal((await call(`/api/designer/media/${ownerAsset.id}`, { token: 'other' })).status, 404);
  assert.equal((await call(`/api/designer/media/${ownerAsset.id}`, { token: 'owner' })).status, 200);
  assert.equal((await call(`/api/admin/designer-media/${ownerAsset.id}`, { token: 'admin' })).status, 200);
  assert.equal((await call('/api/designer/projects', { token: 'other' })).body.total, 0);
  assert.equal((await call('/api/projects/designer-house')).status, 404);
  const updated = await call(`/api/designer/projects/${projectId}`, { method: 'PATCH', token: 'owner', body: {
    name: 'Bản đầu', type: 'Nhà ở', style: 'Hiện đại', city: 'Huế', story: 'Một câu chuyện dài về công trình được thiết kế tại Huế.', imageIds: [ownerAsset.id],
  } });
  assert.equal(updated.status, 200); assert.equal(updated.body.project.version, 2);
});

test('publish approval uses the immutable submitted snapshot and is idempotent', async () => {
  const submitted = await post(`/api/designer/projects/${projectId}/publish-requests`, 'owner');
  assert.equal(submitted.status, 201, JSON.stringify(submitted.body)); requestId = submitted.body.request.id;
  assert.equal((await post(`/api/designer/projects/${projectId}/publish-requests`, 'owner')).status, 409);
  await call(`/api/designer/projects/${projectId}`, { method: 'PATCH', token: 'owner', body: { name: 'Bản sửa chưa duyệt' } });
  assert.equal((await call('/api/projects/designer-house')).status, 404);
  const preapproval = await db.designerAsset.findUnique({ where: { id: ownerAsset.id } });
  assert.equal((await call(`/api/media/approved/${preapproval.publicImageId}`)).status, 404);
  const approved = await post(`/api/admin/publish-requests/${requestId}/approve`, 'admin');
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const publicProject = await call('/api/projects/designer-house');
  assert.equal(publicProject.body.project.name, 'Bản đầu');
  const current = await call(`/api/designer/projects/${projectId}`, { token: 'owner' });
  assert.equal(current.body.project.name, 'Bản sửa chưa duyệt'); assert.equal(current.body.project.hasUnpublishedChanges, true);
  assert.equal((await post(`/api/admin/publish-requests/${requestId}/approve`, 'admin')).status, 200);
  assert.equal(await db.project.count({ where: { slug: 'designer-house' } }), 1);
  const image = publicProject.body.project.images[0];
  assert.match(image.url, /^\/api\/media\/approved\//);
  const [card] = (await call('/api/designers/' + creatorId)).body.projects.items;
  assert.equal(card.coverUrl, image.url);
  assert.equal('images' in card || 'story' in card, false);
  assert.equal((await call('/api/designers/' + creatorId + '?page=50')).body.projects.total, 1);
  const directory = await call('/api/designers?page=50');
  assert.deepEqual(directory.body.items, []);
  assert.ok(directory.body.total >= 1);
  assert.equal((await call(image.url)).status, 200);
});

test('rejection leaves the previous public version and requires a bounded reason', async () => {
  const submitted = await post(`/api/designer/projects/${projectId}/publish-requests`, 'owner');
  const id = submitted.body.request.id;
  assert.equal((await post(`/api/admin/publish-requests/${id}/approve`, 'owner')).status, 403);
  assert.equal((await post(`/api/admin/publish-requests/${id}/reject`, 'admin', { reason: 'x'.repeat(2001) })).status, 422);
  const rejected = await post(`/api/admin/publish-requests/${id}/reject`, 'admin', { reason: 'Cần sửa nội dung.' });
  assert.equal(rejected.status, 200); assert.equal(rejected.body.request.status, 'rejected');
  assert.equal((await call('/api/projects/designer-house')).body.project.name, 'Bản đầu');
  assert.equal((await post(`/api/admin/publish-requests/${id}/approve`, 'admin')).status, 409);
  assert.equal((await call(`/api/designer/projects/${projectId}/publish-requests`, { token: 'owner' })).body.total, 2);
});

test('unpublish hides every public query and cancels pending approvals; republish needs review', async () => {
  const submitted = await post(`/api/designer/projects/${projectId}/publish-requests`, 'owner');
  const cancelledId = submitted.body.request.id;
  const image = (await call('/api/projects/designer-house')).body.project.images[0];
  assert.equal((await post(`/api/designer/projects/${projectId}/unpublish`, 'owner')).status, 200);
  assert.equal((await post(`/api/designer/projects/${projectId}/unpublish`, 'owner')).status, 200);
  assert.equal((await call('/api/projects/designer-house')).status, 404);
  assert.equal((await call('/api/projects')).body.total, 0);
  assert.deepEqual((await call('/api/projects/filters')).body.cities, []);
  assert.equal((await call(`/api/designers/${creatorId}`)).body.projects.total, 0);
  assert.equal((await call(image.url)).status, 404);
  assert.equal((await post(`/api/admin/publish-requests/${cancelledId}/approve`, 'admin')).status, 409);
  // An approval retry on an old approved request cannot republish an unpublished project.
  assert.equal((await post(`/api/admin/publish-requests/${requestId}/approve`, 'admin')).status, 200);
  assert.equal((await call('/api/projects/designer-house')).status, 404);
  const republish = await post(`/api/designer/projects/${projectId}/publish-requests`, 'owner');
  assert.equal(republish.status, 201);
  assert.equal((await call('/api/projects/designer-house')).status, 404);
  assert.equal((await post(`/api/admin/publish-requests/${republish.body.request.id}/approve`, 'admin')).status, 200);
  assert.equal((await call('/api/projects/designer-house')).body.project.name, 'Bản sửa chưa duyệt');
  assert.equal((await call(image.url)).status, 200);
});

test('soft archive preserves revisions and media and blocks further draft writes', async () => {
  const archived = await call(`/api/designer/projects/${projectId}`, { token: 'owner', method: 'DELETE' });
  assert.equal(archived.status, 200); assert.equal(archived.body.project.status, 'archived');
  assert.equal((await call('/api/projects/designer-house')).status, 404);
  assert.equal((await call(`/api/designer/projects/${projectId}`, { token: 'owner' })).status, 200);
  assert.equal((await post(`/api/designer/projects/${projectId}/publish-requests`, 'owner')).status, 409);
  assert.equal((await call(`/api/designer/projects/${projectId}`, { token: 'owner', method: 'PATCH', body: { name: 'Changed' } })).status, 409);
  assert.ok(await db.publishRequest.count({ where: { projectId } }) >= 4);
  assert.ok(await db.designerAsset.count() >= 2);
  // Admin CRUD can change a public record independently; repeated owner archive
  // must still hide it even when the workflow was already archived.
  assert.equal((await call('/api/admin/projects/designer-house', { method: 'PATCH', token: 'admin', body: { status: 'published' } })).status, 200);
  assert.equal((await call('/api/projects/designer-house')).status, 200);
  assert.equal((await call(`/api/designer/projects/${projectId}`, { token: 'owner', method: 'DELETE' })).status, 200);
  assert.equal((await call('/api/projects/designer-house')).status, 404);
});

test('private upload route authenticates and validates multipart fields before storing', async () => {
  const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } }).png().toBuffer();
  const form = extra => { const data = new FormData(); data.append('image', new Blob([image], { type: 'image/png' }), 'image.png'); if (extra) data.append('userId', ids.other); return data; };
  let response = await fetch(base + '/api/designer/media/images', { method: 'POST', headers: { Authorization: 'Bearer member' }, body: form() });
  assert.equal(response.status, 403); assert.equal(privatePutCount, 0);
  response = await fetch(base + '/api/designer/media/images', { method: 'POST', headers: { Authorization: 'Bearer owner' }, body: form(true) });
  assert.equal(response.status, 422); assert.equal(privatePutCount, 0);
  response = await fetch(base + '/api/designer/media/images', { method: 'POST', headers: { Authorization: 'Bearer owner' }, body: form() });
  assert.equal(response.status, 201); assert.equal(privatePutCount, 1);
  const result = await response.json(); assert.equal(result.asset.url, undefined);
  assert.equal((await db.designerAsset.findUnique({ where: { id: result.asset.id } })).authUserId, ids.owner);
});

test('private uploads store no public URL, clean up on DB failure and never read unauthorized objects', async () => {
  const beforeReads = readCount;
  assert.equal((await call(`/api/designer/media/${ownerAsset.id}`, { token: 'other' })).status, 404);
  assert.equal(readCount, beforeReads);
  const commands = [];
  const client = { send: async command => { commands.push(command); return {}; } };
  const file = { buffer: await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } }).png().toBuffer() };
  const uploaded = await uploadPrivateImage(db, ids.owner, file, { alt: 'Ảnh riêng tư', credit: '' }, client);
  assert.equal(uploaded.url, undefined); assert.equal(commands[0].input.Bucket, 'private-test');
  assert.equal(commands[0].input.CacheControl, 'private, no-store');
  assert.equal((await db.designerAsset.findUnique({ where: { id: uploaded.id } })).publicImageId, null);
  commands.length = 0;
  await assert.rejects(uploadPrivateImage({ designerAsset: { create: async () => { throw new Error('db failure'); } } }, ids.owner, file, {}, client), /db failure/);
  assert.equal(commands.length, 2); assert.equal(commands[1].constructor.name, 'DeleteObjectCommand');
  const previousBucket = process.env.R2_PRIVATE_MEDIA_BUCKET; process.env.R2_PRIVATE_MEDIA_BUCKET = process.env.R2_MEDIA_BUCKET;
  try { await assert.rejects(uploadPrivateImage(db, ids.owner, file, {}, client), error => error.status === 503); }
  finally { process.env.R2_PRIVATE_MEDIA_BUCKET = previousBucket; }
});

test('explicit shared-bucket mode stores Designer files under its prefix and preserves API image routes', async () => {
  const previous = Object.fromEntries(['R2_PRIVATE_MEDIA_BUCKET', 'R2_PRIVATE_MEDIA_PREFIX', 'R2_DESIGNER_MEDIA_ALLOW_SHARED_BUCKET', 'R2_PUBLIC_BASE_URL'].map(key => [key, process.env[key]]));
  try {
    process.env.R2_PRIVATE_MEDIA_BUCKET = process.env.R2_MEDIA_BUCKET;
    process.env.R2_PRIVATE_MEDIA_PREFIX = 'nep-private';
    process.env.R2_DESIGNER_MEDIA_ALLOW_SHARED_BUCKET = 'true';
    process.env.R2_PUBLIC_BASE_URL = 'https://media.example.com';
    assert.equal(isPrivateStorageConfigured(), true);
    const commands = [];
    const file = { buffer: await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } }).png().toBuffer() };
    const uploaded = await uploadPrivateImage(db, ids.owner, file, { alt: 'Ảnh Designer', credit: '' }, { send: async command => { commands.push(command); } });
    const asset = await db.designerAsset.findUnique({ where: { id: uploaded.id } });
    assert.equal(asset.bucket, 'public-test');
    assert.match(asset.objectKey, new RegExp(`^nep-private/${ids.owner}/[a-f0-9-]+\\.webp$`));
    assert.equal(commands[0].input.Key, asset.objectKey);
    assert.equal(uploaded.url, undefined);
    const stored = await readObject(asset, { send: async command => {
      assert.equal(command.input.Bucket, 'public-test');
      assert.equal(command.input.Key, asset.objectKey);
      return { Body: { transformToByteArray: async () => commands[0].input.Body } };
    } });
    assert.equal((await sharp(stored.buffer).metadata()).format, 'webp');
    assert.equal((await call(`/api/designer/media/${uploaded.id}`, { token: 'other' })).status, 404);
    assert.equal((await call(`/api/designer/media/${uploaded.id}`, { token: 'owner' })).status, 200);
    const profile = await call('/api/designers/me', { token: 'owner', method: 'PATCH', body: { avatarAssetId: uploaded.id } });
    assert.equal(profile.status, 200);
    assert.match(profile.body.designer.avatarUrl, /^\/api\/media\/approved\/\d+$/);
    assert.equal((await call(profile.body.designer.avatarUrl)).status, 200);
    await call('/api/designers/me', { token: 'owner', method: 'PATCH', body: { avatarAssetId: null } });
    assert.equal((await call(profile.body.designer.avatarUrl)).status, 404);
    assert.equal(publicImageUrl({ id: 42n, bucket: 'public-test', objectKey: 'nep-media/projects/cover.webp' }), 'https://media.example.com/nep-media/projects/cover.webp');
    assert.equal(publicImageUrl({ id: 43n, bucket: 'public-test', objectKey: 'avatars/account/avatar.webp' }), 'https://media.example.com/avatars/account/avatar.webp');
    assert.equal(publicImageUrl({ id: 44n, bucket: 'public-test', objectKey: 'nep-private-other/cover.webp' }), 'https://media.example.com/nep-private-other/cover.webp');
    process.env.R2_PRIVATE_MEDIA_PREFIX = '/';
    assert.equal(isPrivateStorageConfigured(), false);
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test('failed approval rolls back media promotion and leaves the request pending', async () => {
  const fields = { name: 'Dự án chờ duyệt', type: 'Nhà ở', style: 'Hiện đại', city: 'Huế', story: 'Nội dung hoàn chỉnh đủ độ dài để gửi duyệt công trình.', imageIds: [otherAsset.id] };
  const created = await post('/api/designer/projects', 'other', { slug: 'slug-collision', ...fields });
  assert.equal(created.status, 201);
  const submitted = await post(`/api/designer/projects/${created.body.project.id}/publish-requests`, 'other');
  assert.equal(submitted.status, 201);
  const official = await post('/api/admin/projects', 'admin', { slug: 'slug-collision', name: 'Bài biên tập', creatorId: 'legacy-studio', type: 'Nhà ở', style: 'Hiện đại', city: 'Huế' });
  assert.equal(official.status, 201);
  const countBefore = await db.image.count();
  const approved = await post(`/api/admin/publish-requests/${submitted.body.request.id}/approve`, 'admin');
  assert.equal(approved.status, 409); assert.equal(approved.body.code, 'SLUG_TAKEN');
  assert.equal((await db.designerAsset.findUnique({ where: { id: otherAsset.id } })).publicImageId, null);
  assert.equal(await db.image.count(), countBefore);
  assert.equal((await db.publishRequest.findUnique({ where: { id: submitted.body.request.id } })).status, 'pending');
  assert.equal((await db.project.findUnique({ where: { slug: 'slug-collision' } })).name, 'Bài biên tập');
});

test('simultaneous submissions stay unique and an approval cannot race past owner unpublish', async () => {
  const created = await post('/api/designer/projects', 'other', { slug: 'concurrent-review', name: 'Công trình đồng thời', type: 'Nhà ở', style: 'Hiện đại', city: 'Huế', story: 'Một câu chuyện hoàn chỉnh để gửi duyệt nội dung công trình.', imageIds: [otherAsset.id] });
  assert.equal(created.status, 201);
  const id = created.body.project.id;
  const submissions = await Promise.all([post(`/api/designer/projects/${id}/publish-requests`, 'other'), post(`/api/designer/projects/${id}/publish-requests`, 'other')]);
  assert.deepEqual(submissions.map(result => result.status).sort(), [201, 409]);
  const request = submissions.find(result => result.status === 201).body.request;
  const results = await Promise.all([post(`/api/admin/publish-requests/${request.id}/approve`, 'admin'), post(`/api/designer/projects/${id}/unpublish`, 'other')]);
  assert.ok([200, 409].includes(results[0].status)); assert.equal(results[1].status, 200);
  assert.equal((await call('/api/projects/concurrent-review')).status, 404);
  assert.equal((await db.designerProject.findUnique({ where: { id } })).status, 'unpublished');
  assert.equal(await db.publishRequest.count({ where: { projectId: id, status: 'pending' } }), 0);
});

test('one-step submission and paginated admin inbox cover both kinds without exposing private fields', async () => {
  const path = '/api/admin/review-inbox';
  assert.equal((await call(path, { token: 'owner' })).status, 403);
  const input = { slug: 'inbox-house', name: 'Nhà bên hiên', type: 'Nhà ở', style: 'Hiện đại', city: 'Huế',
    area: 100, floors: 1, beds: 2, year: 2024, story: 'Một câu chuyện hoàn chỉnh để gửi duyệt nội dung công trình.', imageIds: [otherAsset.id] };
  const submit = '/api/designer/projects/submit';
  assert.equal((await post(submit, 'other', { ...input, story: '' })).status, 422);
  assert.equal((await post(submit, 'owner', input)).status, 422);
  const created = await post(submit, 'other', input);
  assert.equal(created.status, 201);
  assert.equal(created.body.project.status, 'pending');
  const get = async query => (await call(path + query, { token: 'admin' })).body;
  const all = await get('');
  assert.ok(all.items.some(i => i.category === 'applications'));
  assert.ok(all.items.some(i => i.category === 'publish' && i.title === input.name && i.status === 'pending'));
  assert.ok(all.items.every(i => !i.email && !i.snapshot && !i.data));
  assert.deepEqual((await get('?pageSize=1&page=2')).items, [all.items[1]]);
  const filtered = await get('?category=publish&status=pending');
  assert.ok(filtered.items.length && filtered.items.every(i => i.category === 'publish' && i.status === 'pending'));
  assert.equal((await get('?category=applications&status=cancelled')).total, 0);
});

test('public contact goes to the private admin inbox and can be handled only by admins', async () => {
  const path = '/api/contact-messages';
  const body = { name: ' Hà An ', email: 'an@example.com', subject: 'Góp ý về Nép', message: 'Góp ý về bài viết\nXin cảm ơn.' };
  for (const bad of [{ email: 'bad' }, { subject: 'other' }, { message: ' '.repeat(30) }, { handledAt: null }]) {
    assert.equal((await post(path, undefined, { ...body, ...bad })).status, 422);
  }
  const receipt = await post(path, undefined, body);
  assert.equal(receipt.status, 201);
  assert.deepEqual(receipt.body, { received: true });
  assert.equal((await post(path, undefined, body)).status, 429);
  const inbox = '/api/admin/review-inbox?category=contact';
  const get = url => call(url, { token: 'admin' });
  const fresh = (await get(inbox + '&status=new')).body;
  assert.equal(fresh.total, 1);
  const [item] = fresh.items;
  assert.equal(item.title, body.subject);
  assert.equal(item.author, 'Hà An');
  assert.equal(typeof item.id, 'string');
  assert.ok(!('message' in item) && !('email' in item));
  const detail = '/api/admin/contact-messages/' + item.id;
  for (const token of [undefined, 'member', 'owner']) {
    const denied = token ? 403 : 401;
    assert.equal((await call(detail, { token })).status, denied);
    assert.equal((await post(detail + '/handle', token)).status, denied);
  }
  const res = await get(detail);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.body.contact.email, body.email);
  assert.equal(res.body.contact.message, body.message);
  assert.equal(res.body.contact.handledAt, null);
  const handled = await post(detail + '/handle', 'admin');
  assert.equal(handled.status, 200);
  assert.ok(handled.body.handledAt);
  assert.deepEqual((await post(detail + '/handle', 'admin')).body, handled.body);
  assert.equal((await get(inbox + '&status=handled')).body.total, 1);
  assert.equal((await get(inbox + '&status=new')).body.total, 0);
  assert.equal((await get('/api/admin/contact-messages/9223372036854775808')).status, 422);
});

test('designer notifications use the actual submitted version and decision time, scoped to the owner', async () => {
  const path = '/api/designer/notifications';
  assert.equal((await call(path)).status, 401);
  assert.equal((await call(path, { token: 'member' })).status, 403);
  const own = await call(path, { token: 'owner' });
  assert.equal(own.status, 200);
  assert.match(own.headers.get('cache-control'), /no-store/);
  const approved = own.body.items.find(item => item.id === requestId);
  const request = await db.publishRequest.findUnique({ where: { id: requestId } });
  assert.deepEqual(approved, { id: requestId, projectId, title: 'Bản đầu', status: 'approved',
    version: request.version, reason: null, occurredAt: request.reviewedAt.toISOString() });
  assert.ok(own.body.items.some(item => !item.projectId && item.status === 'approved'));
  assert.ok(own.body.items.every((item, i, items) => !i || items[i - 1].occurredAt >= item.occurredAt));
  const other = await call(path, { token: 'other' });
  assert.ok(other.body.items.some(item => item.status === 'pending' && item.title === 'Nhà bên hiên'));
  assert.ok(other.body.items.every(item => !own.body.items.some(row => row.id === item.id)));
});

test('review notifications filter by owner and status before pagination', async () => {
  const entries = ['pending', 'published', 'rejected', ...Array(20).fill('draft')];
  await db.designerProject.createMany({ data: entries.map((status, i) => ({
    creatorId, status, slug: 'notice-' + i, data: { name: 'Notice ' + i },
    updatedAt: new Date(Date.now() + (i + 1) * 60000)
  })) });
  const list = async (query, token = 'owner') => (await call('/api/designer/projects?' + query, { token })).body;
  assert.ok((await list('pageSize=20')).items.every(row => row.status === 'draft'));
  const reviews = await list('view=reviews&pageSize=2');
  assert.deepEqual(reviews.items.map(row => row.slug), ['notice-2', 'notice-1']);
  assert.equal((await list('view=reviews&pageSize=2&page=2')).items[0].slug, 'notice-0');
  assert.ok(reviews.total >= 3 && reviews.total <= (await list('')).total - 20);
  assert.ok((await list('view=reviews', 'other')).items.every(row => !row.slug.startsWith('notice-')));
  assert.equal((await call('/api/designer/projects?view=invalid', { token: 'owner' })).status, 422);
});

test('application rate limiting returns structured 429 with Retry-After', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await post('/api/designer-applications', 'throttled', {})).status, 422);
  const limited = await post('/api/designer-applications', 'throttled', {});
  assert.equal(limited.status, 429); assert.equal(limited.body.code, 'RATE_LIMITED'); assert.ok(Number(limited.headers.get('retry-after')) > 0);
});
