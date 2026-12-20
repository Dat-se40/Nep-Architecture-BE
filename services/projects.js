const HttpError = require('../lib/http-error');
const { Prisma: { sql, join } } = require('../generated/prisma');
const { publicImageUrl, r2Config, isR2Configured } = require('../configuration/r2');
const { publicCache, catalogWrite } = require('../lib/public-cache');
const publicProjects = require('./public-projects');
const { publicSrcSet } = require('./image-variants');

const creatorSelect = { id: true, name: true, city: true, kind: true };
const includeProject = (detail = true) => ({
  creator: { select: creatorSelect },
  images: { orderBy: { position: 'asc' }, include: { image: true }, ...(detail ? {} : { take: 1 }) },
});

function projectDTO(project) {
  const images = project.images.map(({ image, position }) => ({
    id: image.id.toString(),
    position,
    url: publicImageUrl(image),
    srcSet: publicSrcSet(image),
    alt: image.alt,
    credit: image.credit,
  }));

  return {
    slug: project.slug, name: project.name, creatorId: project.creatorId,
    type: project.type, style: project.style, city: project.city,
    area: project.area === null ? null : Number(project.area),
    floors: project.floors, beds: project.beds, year: project.year,
    story: project.story, status: project.status,
    publishedAt: project.publishedAt?.toISOString() || null,
    creator: project.creator, images, coverUrl: images[0]?.url || null,
    coverSrcSet: images[0]?.srcSet,
  };
}

function adminWhere(query) {
  const where = query.status ? { status: query.status } : {};
  for (const field of ['type', 'style', 'city', 'creatorId']) {
    if (query[field]) where[field] = query[field];
  }
  const conditions = [];
  if (query.area === 'small') conditions.push({ area: { lt: 150 } });
  if (query.area === 'medium') conditions.push({ area: { gte: 150, lte: 250 } });
  if (query.area === 'large') conditions.push({ area: { gt: 250 } });
  if (query.minArea !== undefined) conditions.push({ area: { gte: query.minArea } });
  if (query.maxArea !== undefined) conditions.push({ area: { lte: query.maxArea } });
  if (conditions.length) where.AND = conditions;
  return where;
}

// Fold Vietnamese in PostgreSQL before pagination, without requiring the unaccent extension.
async function searchAdmin(tx, query) {
  const term = query.q.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[đĐ]/g, 'd').toLowerCase();
  const fields = [sql`p.name`, sql`p.type`, sql`p.style`, sql`p.city`, sql`c.name`];
  const marks = 'Đđ\u0300\u0301\u0303\u0309\u0323\u0302\u0306\u031b';
  const matches = fields.map(field => sql`strpos(lower(translate(normalize(${field}, NFD),
      ${marks}, 'dd')), ${term}) > 0`);
  const where = publicProjects.fieldConditions(query);
  if (query.status) where.push(sql`p.status::text = ${query.status}`);
  where.push(sql`(${join(matches, ' OR ')})`);
  const order = query.sort === 'area' ? sql`area ASC NULLS LAST` : query.sort === 'name'
    ? sql`name ASC` : sql`published_at DESC NULLS LAST`;
  const [result] = await tx.$queryRaw`WITH hits AS (
      SELECT p.slug, p.name, p.area, p.published_at FROM nep.projects p
      JOIN nep.creators c ON c.id = p.creator_id WHERE ${join(where, ' AND ')}
    ) SELECT count(*)::int AS total, ARRAY(SELECT slug FROM hits ORDER BY ${order}, slug
      LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}) AS slugs FROM hits`;
  const rows = await tx.project.findMany({ where: { slug: { in: result.slugs } }, include: includeProject(false) });
  const bySlug = new Map(rows.map(row => [row.slug, row]));
  return [result.slugs.map(slug => bySlug.get(slug)), result.total];
}

function createProjectService(db) {
  const cache = publicCache(db);
  async function list(query, admin = false) {
    if (!admin) return cache.read(['projects', query], 120, () => publicProjects.list(db, query));
    const where = adminWhere(query);
    const firstOrder = query.sort === 'area' ? { area: { sort: 'asc', nulls: 'last' } }
      : query.sort === 'name' ? { name: 'asc' }
        : { publishedAt: { sort: 'desc', nulls: 'last' } };
    const [projects, total] = await db.$transaction(query.q ? tx => searchAdmin(tx, query) : [
      db.project.findMany({ where, include: includeProject(false), orderBy: [firstOrder, { slug: 'asc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
      db.project.count({ where }),
    ], { isolationLevel: 'RepeatableRead' });
    return { items: projects.map(projectDTO), total, page: query.page, pageSize: query.pageSize, totalPages: Math.ceil(total / query.pageSize) };
  }

  async function detail(slug, admin = false) {
    if (!admin) return cache.read(['project', slug], 300, async () => ({
      value: projectDTO(await publicProjects.detail(db, slug)),
    }));
    const project = await db.project.findFirst({ where: { slug }, include: includeProject() });
    if (!project) throw new HttpError(404, 'Không tìm thấy công trình.');
    return projectDTO(project);
  }

  async function checkReferences(tx, input) {
    if (input.creatorId && !await tx.creator.findUnique({ where: { id: input.creatorId }, select: { id: true } })) {
      throw new HttpError(400, 'Người thiết kế không tồn tại. Bạn tạo hoặc chọn lại người thiết kế.');
    }
    if (input.imageIds?.length) {
      const count = await tx.image.count({ where: { id: { in: input.imageIds.map(BigInt) }, OR: [
        { bucket: r2Config().bucket }, { designerAsset: { isNot: null } },
      ] } });
      if (count !== input.imageIds.length) throw new HttpError(400, 'Ảnh không tồn tại trong thư viện ảnh công khai.');
    }
  }

  function writeData(input, existing) {
    const { imageIds, ...data } = input;
    if (data.publishedAt !== undefined) data.publishedAt = data.publishedAt ? new Date(data.publishedAt) : null;
    const status = data.status || existing?.status || 'draft';
    const publishedAt = data.publishedAt === undefined ? existing?.publishedAt : data.publishedAt;
    if (status === 'published' && !publishedAt) data.publishedAt = new Date();
    if (imageIds !== undefined) {
      data.images = {
        ...(existing ? { deleteMany: {} } : {}),
        create: imageIds.map((id, position) => ({ imageId: BigInt(id), position })),
      };
    }
    return data;
  }

  async function create(input) {
    return db.$transaction(async tx => {
      await checkReferences(tx, input);
      const project = await tx.project.create({ data: writeData(input), include: includeProject() });
      return projectDTO(project);
    });
  }

  async function update(slug, input) {
    return db.$transaction(async tx => {
      const existing = await tx.project.findUnique({ where: { slug } });
      if (!existing) throw new HttpError(404, 'Không tìm thấy công trình.');
      await checkReferences(tx, input);
      const project = await tx.project.update({ where: { slug }, data: writeData(input, existing), include: includeProject() });
      return projectDTO(project);
    });
  }

  async function archive(slug) {
    const project = await db.project.update({ where: { slug }, data: { status: 'archived' }, include: includeProject() });
    return projectDTO(project);
  }

  const filters = () => cache.read(['filters'], 600, () => publicProjects.filters(db));
  const collections = () => cache.read(['collections'], 300, () => publicProjects.collections(db));

  async function options() {
    const creators = await db.creator.findMany({ select: creatorSelect, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
    return { creators, mediaConfigured: isR2Configured() };
  }

  async function createCreator(input) {
    return db.creator.create({ data: { ...input, tags: [] }, select: creatorSelect });
  }

  return {
    list, detail, filters, collections, options, createCreator,
    create: input => catalogWrite(db, create(input)),
    update: (slug, input) => catalogWrite(db, update(slug, input)),
    archive: slug => catalogWrite(db, archive(slug)),
  };
}

module.exports = { createProjectService, projectDTO };
