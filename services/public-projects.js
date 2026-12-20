const { Prisma: { sql, join } } = require('../generated/prisma');
const { publicImageUrl } = require('../configuration/r2');
const { publicSrcSet } = require('./image-variants');
const HttpError = require('../lib/http-error');

// Use database time for both visibility and the maximum lifetime of this snapshot.
const nextProject = sql`(SELECT EXTRACT(EPOCH FROM (min(published_at) - now()))::float8 * 1000
  FROM nep.projects WHERE status = 'published' AND published_at > now())`;
const published = sql`p.status = 'published' AND p.published_at <= now()`;
const imageFields = sql`jsonb_build_object('id', i.id::text, 'bucket', i.bucket, 'objectKey', i.object_key)`;
const projectFields = sql`p.slug, p.name, p.creator_id AS "creatorId", p.type, p.style, p.city,
  p.area::float8 AS area, p.floors, p.beds, p.year, p.status::text AS status, p.published_at AS "publishedAt",
  jsonb_build_object('id', c.id, 'name', c.name, 'city', c.city, 'kind', c.kind) AS creator`;

function fieldConditions(query) {
  const where = [];
  if (query.creatorId) where.push(sql`p.creator_id = ${query.creatorId}`);
  if (query.type) where.push(sql`p.type = ${query.type}`);
  if (query.style) where.push(sql`p.style = ${query.style}`);
  if (query.city) where.push(sql`p.city = ${query.city}`);
  if (query.area === 'small') where.push(sql`p.area < 150`);
  if (query.area === 'medium') where.push(sql`p.area BETWEEN 150 AND 250`);
  if (query.area === 'large') where.push(sql`p.area > 250`);
  if (query.minArea !== undefined) where.push(sql`p.area >= ${query.minArea}::numeric`);
  if (query.maxArea !== undefined) where.push(sql`p.area <= ${query.maxArea}::numeric`);
  return where;
}

function conditions(query) {
  const where = [published, ...fieldConditions(query)];
  if (query.q) {
    const term = '%' + query.q + '%';
    where.push(sql`(p.name ILIKE ${term} OR p.type ILIKE ${term} OR p.style ILIKE ${term}
      OR p.city ILIKE ${term} OR c.name ILIKE ${term})`);
  }
  return join(where, ' AND ');
}

// One snapshot for count and page, including pages beyond the last result.
// Fetch the first image only after pagination, never the gallery or long story.
function projectPage(query) {
  const order = query.sort === 'area' ? sql`p.area ASC NULLS LAST`
    : query.sort === 'name' ? sql`p.name ASC` : sql`p."publishedAt" DESC`;
  return sql`WITH filtered AS (
      SELECT ${projectFields} FROM nep.projects p JOIN nep.creators c ON c.id = p.creator_id
      WHERE ${conditions(query)}
    ), page AS (
      SELECT * FROM filtered p ORDER BY ${order}, p.slug
      LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}
    )
    SELECT (SELECT count(*)::int FROM filtered) AS total, ${nextProject} AS "nextMs",
      coalesce(jsonb_agg(to_jsonb(p) || jsonb_build_object('cover', pic.cover)
        ORDER BY ${order}, p.slug), '[]'::jsonb) AS items
    FROM page p LEFT JOIN LATERAL (
      SELECT ${imageFields} AS cover FROM nep.project_images pi JOIN nep.images i ON i.id = pi.image_id
      WHERE pi.project_slug = p.slug ORDER BY pi.position LIMIT 1
    ) pic ON true`;
}

function pageDTO(row, { page, pageSize }) {
  const items = row.items.map(({ cover, publishedAt, ...fields }) => ({
    ...fields, publishedAt: new Date(publishedAt).toISOString(), coverUrl: cover ? publicImageUrl(cover) : null,
    coverSrcSet: publicSrcSet(cover),
  }));
  return { items, total: row.total, page, pageSize, totalPages: Math.ceil(row.total / pageSize) };
}

async function list(db, query) {
  const [row] = await db.$queryRaw(projectPage(query));
  return { value: pageDTO(row, query), nextMs: row.nextMs };
}

async function detail(db, slug) {
  const [row] = await db.$queryRaw`
    SELECT ${projectFields}, p.story, (
      SELECT coalesce(jsonb_agg(jsonb_build_object('position', pi.position,
        'image', ${imageFields} || jsonb_build_object('alt', i.alt, 'credit', i.credit))
        ORDER BY pi.position), '[]'::jsonb)
      FROM nep.project_images pi JOIN nep.images i ON i.id = pi.image_id WHERE pi.project_slug = p.slug
    ) AS images
    FROM nep.projects p JOIN nep.creators c ON c.id = p.creator_id
    WHERE ${published} AND p.slug = ${slug}`;
  if (!row) throw new HttpError(404, 'Không tìm thấy công trình.');
  return row;
}

async function filters(db) {
  const [{ nextMs, ...value }] = await db.$queryRaw`
    SELECT array_agg(DISTINCT p.type) AS types, array_agg(DISTINCT p.style) AS styles,
      array_agg(DISTINCT p.city) AS cities, ${nextProject} AS "nextMs"
    FROM nep.projects p WHERE ${published}`;
  for (const field of ['types', 'styles', 'cities']) {
    value[field] = (value[field] || []).sort((a, b) => a.localeCompare(b, 'vi'));
  }
  return { value, nextMs };
}

async function collections(db) {
  const [{ rows, nextMs }] = await db.$queryRaw`
    SELECT ${nextProject} AS "nextMs", coalesce(jsonb_agg(jsonb_build_object(
      'type', p.type, 'style', p.style, 'images', (
        SELECT jsonb_agg(pic.image ORDER BY pic.position) FROM (
          SELECT pi.position, ${imageFields} AS image
          FROM nep.project_images pi JOIN nep.images i ON i.id = pi.image_id
          WHERE pi.project_slug = p.slug ORDER BY pi.position LIMIT 2
        ) pic
      )) ORDER BY p.published_at DESC, p.slug), '[]'::jsonb) AS rows
    FROM nep.projects p WHERE ${published}`;
  const types = new Map(), styles = new Map();
  function add(groups, value, cover) {
    const group = groups.get(value) || { value, count: 0, coverUrl: null };
    group.count++;
    if (!group.coverUrl && cover) {
      group.coverUrl = publicImageUrl(cover);
      group.coverSrcSet = publicSrcSet(cover);
    }
    groups.set(value, group);
  }
  for (const row of rows) {
    const [first, second] = (row.images || []).filter(publicImageUrl);
    add(types, row.type, first || second);
    add(styles, row.style, second || first);
  }
  const sorted = groups => [...groups.values()].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value, 'vi'));
  return { value: { types: sorted(types), styles: sorted(styles) }, nextMs };
}

module.exports = { list, detail, filters, collections, projectPage, pageDTO, nextProject, published, imageFields, fieldConditions };
