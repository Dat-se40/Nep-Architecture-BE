const fs = require('node:fs/promises');
const path = require('node:path');
const { z } = require('zod');
const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { createCreator, createProject, slug } = require('../validation/projects');
const { article } = require('../validation/articles');
const { articleData } = require('../services/article-data');
const { storePublicImage, prepareVariants } = require('../services/media');
const { getR2Client, publicImageUrl } = require('../configuration/r2');
const { readImages } = require('./import-images');

const text = z.string().trim().min(1).max(300);
const manifest = z.object({
  source: z.url({ protocol: /^https$/ }).max(1500).refine(url => !/[\s()]/.test(url)),
  creator: createCreator.extend({
    bio: text.optional(), kind: text.optional(),
    description: text.optional(), philosophy: text.optional(),
    websiteUrl: z.url({ protocol: /^https$/ }).max(500).optional(),
    tags: z.array(text).max(12).optional(),
  }),
  project: createProject.omit({ imageIds: true, creatorId: true, publishedAt: true, status: true }),
  credit: text, cover: text.optional(),
  include: z.array(text).min(1).max(30).refine(names => new Set(names).size === names.length).optional(),
  captions: z.record(text, text).default({}), credits: z.record(text, text).default({}),
  articles: z.array(z.object({ slug, title: text, category: text, excerpt: z.string(), cover: text }).strict()).default([]),
}).strict();

function renderPost(post, images) {
  const { cover, ...fields } = post;
  function find(name) {
    const image = images.get(name);
    if (!image) throw Error('Thiếu ảnh trong bài ' + post.slug + ': ' + name);
    return image;
  }
  const content = fields.content.replace(/\{\{image:([^}\n]+)\}\}/g, (_, name) => find(name).url);
  return article.parse({ ...fields, content, coverId: find(cover).id.toString(), status: 'published' });
}

async function prepare(file, source) {
  const input = manifest.parse(JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')));
  const { creator, articles, credit, captions, credits } = input;
  const project = createProject.parse({ ...input.project, creatorId: creator.id, status: 'published' });
  const { files, duplicates } = await readImages(source, input.cover, input.include);
  const lookup = new Map();
  files.forEach(({ name }, i) => lookup.set(name, { id: i + 1, url: 'https://example.org/preview.webp' }));
  for (const [alias, name] of duplicates) lookup.set(alias, lookup.get(name));
  for (const name of [...Object.keys(captions), ...Object.keys(credits)]) {
    if (!lookup.has(name)) throw Error('Không có ảnh để ghi chú: ' + name);
  }
  if (new Set(articles.map(a => a.slug)).size !== articles.length) throw Error('Trùng slug bài viết.');
  const posts = [];
  for (const item of articles) {
    const post = { ...item, content: await fs.readFile(path.join(path.dirname(file), item.slug + '.md'), 'utf8') };
    renderPost(post, lookup);
    posts.push(post);
  }
  for (const [alias, name] of duplicates) {
    captions[name] ??= captions[alias];
    credits[name] ??= credits[alias];
  }
  const images = files.map(({ name, bytes }, i) => ({ name, bytes, metadata: {
    alt: captions[name] || project.name + ' — ' + (i + 1), credit: credits[name] || credit,
  } }));
  return { creator, project, images, posts, duplicates };
}

async function publish(batch, db, client) {
  if (!client) throw Error('Chưa cấu hình R2 công khai.');
  const { creator, project, images, posts, duplicates } = batch;
  const existing = await db.creator.findUnique({ where: { id: creator.id }, select: { name: true } });
  if (existing && existing.name !== creator.name) throw Error('Mã đơn vị thiết kế đã thuộc về tên khác.');
  if (await db.project.findUnique({ where: { slug: project.slug }, select: { slug: true } }) ||
      await db.article.count({ where: { slug: { in: posts.map(p => p.slug) } } })) {
    throw Error('Đã có công trình hoặc bài viết cùng slug. Dừng trước khi tải ảnh.');
  }
  const uploaded = [];
  try {
    for (const image of images) {
      uploaded.push(await storePublicImage(client, image.bytes, image.metadata));
      console.log('R2', uploaded.length, '/', images.length, image.name);
    }
    await db.$transaction(async tx => {
      const rows = await tx.image.createManyAndReturn({ data: uploaded });
      const byKey = new Map(rows.map(row => [row.objectKey, row]));
      const ordered = uploaded.map(data => byKey.get(data.objectKey));
      const lookup = new Map(images.map(({ name }, i) => [name, { id: ordered[i].id, url: publicImageUrl(ordered[i]) }]));
      for (const [alias, name] of duplicates) lookup.set(alias, lookup.get(name));
      if (!existing) await tx.creator.create({ data: { tags: [], ...creator, coverId: ordered[0].id } });
      const { imageIds, ...data } = createProject.parse({ ...project, imageIds: ordered.map(row => String(row.id)) });
      await tx.project.create({ data: { ...data, publishedAt: new Date(),
        images: { create: imageIds.map((id, position) => ({ imageId: BigInt(id), position })) } } });
      // The first article in the manifest is the featured one.
      const now = Date.now();
      for (const [i, post] of posts.entries()) {
        const input = renderPost(post, lookup);
        await tx.article.create({ data: { slug: input.slug, ...articleData(input, new Date(now - i * 1000)) } });
      }
    }, { timeout: 30000 });
  } catch (error) {
    // A lost response to COMMIT must never delete an image referenced in the DB.
    if (uploaded.length) {
      const refs = await db.image.findMany({ where: { bucket: uploaded[0].bucket,
        objectKey: { in: uploaded.map(row => row.objectKey) } }, select: { objectKey: true } }).catch(() => null);
      for (const { bucket, objectKey } of uploaded) {
        if (!refs) { console.warn('Kiểm tra lại R2:', objectKey); continue; }
        if (refs.some(row => row.objectKey === objectKey)) continue;
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: objectKey }))
          .catch(() => console.warn('Cần dọn ảnh chưa liên kết:', objectKey));
      }
    }
    throw error;
  }
  for (const [i, image] of uploaded.entries()) {
    await prepareVariants(client, image, images[i].bytes);
  }
}

async function main([file, source, mode, ...extra]) {
  if (!file || !source || extra.length || (mode && mode !== '--publish')) {
    throw Error('npm run content:import -- <project.json> <zip-hoac-thu-muc> [--publish]');
  }
  const batch = await prepare(file, source);
  console.log(batch.project.slug, batch.images.length, 'ảnh, bìa', batch.images[0].name, 'bài viết', batch.posts.map(p => p.slug));
  for (const [alias, name] of batch.duplicates) console.log('Bỏ ảnh trùng', alias, '=', name);
  if (!mode) return console.log('Đã kiểm tra, chưa ghi dữ liệu.');
  const db = require('../configuration/database');
  const client = getR2Client();
  try {
    await publish(batch, db, client);
    console.log('Đã đăng', batch.project.slug);
  } finally { client?.destroy(); await db.$disconnect(); }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.code || error.message);
  process.exitCode = 1;
});

module.exports = { prepare, publish, renderPost };
