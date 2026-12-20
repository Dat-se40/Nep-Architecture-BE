const express = require('express');
const authenticate = require('../middleware/authenticate');
const requireAdmin = require('../middleware/require-admin');
const { article, slug } = require('../validation/articles');
const { articleData } = require('../services/article-data');
const HttpError = require('../lib/http-error');
const { Prisma: { sql } } = require('../generated/prisma');
const { publicCache } = require('../lib/public-cache');
const publicJson = require('../middleware/public-json');
const { publicImageUrl, r2Config } = require('../configuration/r2');
const { publicSrcSet, inlineImages } = require('../services/image-variants');

const summary = {
  slug: true, title: true, category: true, excerpt: true, readingTime: true,
  status: true, publishedAt: true, cover: true,
};

function serialize(row) {
  const { cover, readingTime, sections, ...fields } = row;
  return {
    ...fields, time: readingTime, coverId: cover?.id.toString() ?? null,
    coverUrl: cover ? publicImageUrl(cover) : null, credit: cover?.credit || '',
    coverSrcSet: publicSrcSet(cover),
    ...(sections && { content: sections[0]?.markdown || '' }),
  };
}

const publicFields = sql`a.slug, a.title, a.category, a.excerpt, a.reading_time AS "readingTime",
  a.status::text AS status, a.published_at AS "publishedAt",
  CASE WHEN i.id IS NOT NULL THEN jsonb_build_object('id', i.id::text, 'bucket', i.bucket,
    'objectKey', i.object_key, 'credit', i.credit) END AS cover`;
const publishedArticles = sql`FROM nep.articles a LEFT JOIN nep.images i ON i.id = a.cover_id
  WHERE a.status = 'published' AND a.published_at <= now()`;

function createArticleRouter(db, supabase, resolveRole) {
  const router = express.Router();
  const cache = publicCache(db);
  const admin = [authenticate(supabase), requireAdmin(resolveRole)];
  async function save(req, res) {
    const input = article.parse(req.body);
    const { slug: key, coverId } = input;
    const editing = req.method === 'PUT';
    if (editing && key !== req.params.slug) throw new HttpError(422, 'Không thể đổi đường dẫn bài viết.');
    const imageId = coverId ? BigInt(coverId) : null;
    if (imageId) {
      const image = await db.image.findFirst({
        where: { id: imageId, bucket: r2Config().bucket, designerAsset: null },
      });
      if (!image || !publicImageUrl(image)) throw new HttpError(422, 'Ảnh bìa không khả dụng.');
    }
    const previous = editing && await db.article.findUnique({ where: { slug: key }, select: { publishedAt: true } });
    const data = articleData(input, previous?.publishedAt);
    const row = editing
      ? await db.article.update({ where: { slug: key }, data, select: summary })
      : await db.article.create({ data: { ...data, slug: key }, select: summary });
    cache.clear();
    res.status(editing ? 200 : 201).json({ article: serialize(row) });
  }
  router.get('/articles', publicJson, async (req, res) => {
    const result = await cache.read(['articles'], 300, async () => {
      const [row] = await db.$queryRaw`
        SELECT (SELECT EXTRACT(EPOCH FROM (min(published_at) - now()))::float8 * 1000
          FROM nep.articles WHERE status = 'published' AND published_at > now()) AS "nextMs",
          coalesce(jsonb_agg(posts ORDER BY posts."publishedAt" DESC, posts.slug), '[]'::jsonb) AS items
        FROM (SELECT ${publicFields} ${publishedArticles}) posts`;
      const items = row.items.map(post => serialize({ ...post, publishedAt: new Date(post.publishedAt) }));
      return { value: { items }, nextMs: row.nextMs };
    });
    res.set('Cache-Control', 'no-store').json(result);
  });
  router.get('/articles/:slug', publicJson, async (req, res) => {
    const key = slug.parse(req.params.slug);
    const result = await cache.read(['article', key], 300, async () => {
      const [row] = await db.$queryRaw`SELECT ${publicFields}, a.sections ${publishedArticles} AND a.slug = ${key}`;
      if (!row) throw new HttpError(404, 'Không tìm thấy bài viết.');
      const article = serialize(row);
      const sources = [...inlineImages(article.content)].map(([url, image]) => [url, publicSrcSet(image)])
        .filter(([, srcSet]) => srcSet);
      if (sources.length) article.imageSrcSets = Object.fromEntries(sources);
      return { value: { article } };
    });
    res.set('Cache-Control', 'no-store').json(result);
  });
  router.get('/admin/articles', ...admin, async (req, res) => {
    const rows = await db.article.findMany({ select: summary, orderBy: [{ publishedAt: 'desc' }, { slug: 'asc' }] });
    res.set('Cache-Control', 'no-store').json({ items: rows.map(serialize) });
  });
  router.get('/admin/articles/:slug', ...admin, async (req, res) => {
    const row = await db.article.findUnique({
      where: { slug: slug.parse(req.params.slug) }, select: { ...summary, sections: true },
    });
    if (!row) throw new HttpError(404, 'Không tìm thấy bài viết.');
    res.set('Cache-Control', 'no-store').json({ article: serialize(row) });
  });
  router.post('/admin/articles', ...admin, save);
  router.post('/admin/articles/:slug/unpublish', ...admin, async (req, res) => {
    const row = await db.article.update({
      where: { slug: slug.parse(req.params.slug) },
      data: { status: 'draft', publishedAt: null },
      select: summary,
    });
    cache.clear();
    res.json({ article: serialize(row) });
  });
  router.put('/admin/articles/:slug', ...admin, save);
  return router;
}

module.exports = createArticleRouter;
