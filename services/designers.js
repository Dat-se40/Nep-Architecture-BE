const HttpError = require('../lib/http-error');
const { publicImageUrl } = require('../configuration/r2');
const { publicSrcSet } = require('./image-variants');
const { Prisma: { sql } } = require('../generated/prisma');
const { publicCache, catalogWrite } = require('../lib/public-cache');
const { materializeAsset } = require('./designer-media');
const { projectPage, pageDTO, nextProject, published, imageFields } = require('./public-projects');
const { pageResult } = require('./designer-applications');

const profileInclude = { avatar: { include: { designerAsset: { select: { id: true } } } }, cover: { include: { designerAsset: { select: { id: true } } } } };
function profileDTO(row, own = false) {
  return { id: row.id, displayName: row.name, kind: row.kind, city: row.city, bio: row.bio,
    description: row.description, philosophy: row.philosophy, specialties: row.tags,
    websiteUrl: row.websiteUrl, portfolioUrl: row.portfolioUrl, socials: row.socials,
    avatarUrl: row.avatar ? publicImageUrl(row.avatar) : null, coverUrl: row.cover ? publicImageUrl(row.cover) : null,
    coverSrcSet: publicSrcSet(row.cover),
    ...(own ? { contactEmail: row.contactEmail, publicContact: { email: row.showEmail },
      avatarAssetId: row.avatar?.designerAsset?.id || null, coverAssetId: row.cover?.designerAsset?.id || null }
      : row.showEmail ? { contactEmail: row.contactEmail } : {}),
  };
}

// Same visibility rules as publicCreatorWhere, including editorial studios without accounts.
const visibleCreator = sql`(
  (c.auth_user_id IS NULL AND EXISTS (
    SELECT 1 FROM nep.projects p WHERE p.creator_id = c.id AND ${published}
  )) OR (c.auth_user_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM nep.designer_applications a WHERE a.creator_id = c.id AND a.status = 'approved'
  ))
)`;

const publicProfile = sql`SELECT c.id, c.name, c.kind, c.city, c.bio, c.description, c.philosophy, c.tags,
    c.website_url AS "websiteUrl", c.portfolio_url AS "portfolioUrl", c.socials, c.show_email AS "showEmail",
    CASE WHEN c.show_email THEN c.contact_email END AS "contactEmail",
    (SELECT ${imageFields} FROM nep.images i WHERE i.id = c.avatar_id) AS avatar,
    (SELECT ${imageFields} FROM nep.images i WHERE i.id = c.cover_id) AS cover
  FROM nep.creators c WHERE ${visibleCreator}`;

async function ownedCreator(db, userId) {
  const row = await db.creator.findFirst({ where: { authUserId: userId, applications: { some: { authUserId: userId, status: 'approved' } } }, include: profileInclude });
  if (!row) throw new HttpError(403, 'Tài khoản chưa có hồ sơ Designer được duyệt.', 'DESIGNER_REQUIRED');
  return row;
}

function createDesignerService(db) {
  async function own(userId) { return profileDTO(await ownedCreator(db, userId), true); }
  async function update(userId, input) {
    return db.$transaction(async tx => {
      const creator = await ownedCreator(tx, userId);
      const { displayName, specialties, publicContact, avatarAssetId, coverAssetId, ...data } = input;
      if (displayName !== undefined) data.name = displayName;
      if (specialties !== undefined) data.tags = specialties;
      if (publicContact !== undefined) data.showEmail = publicContact.email;
      // Sort asset locks consistently across profile saves and publish approvals.
      for (const id of [...new Set([avatarAssetId, coverAssetId].filter(Boolean))].sort()) await materializeAsset(tx, id, userId);
      for (const [assetId, field] of [[avatarAssetId, 'avatarId'], [coverAssetId, 'coverId']]) {
        if (assetId !== undefined) data[field] = assetId === null ? null : (await tx.designerAsset.findUnique({ where: { id: assetId } })).publicImageId;
      }
      return profileDTO(await tx.creator.update({ where: { id: creator.id }, data, include: profileInclude }), true);
    });
  }
  const cache = publicCache(db);
  function list(query) {
    return cache.read(['designers', query], 300, async () => {
      const [row] = await db.$queryRaw`
        SELECT ${nextProject} AS "nextMs",
          (SELECT count(*)::int FROM nep.creators c WHERE ${visibleCreator}) AS total,
          coalesce(jsonb_agg(profiles ORDER BY profiles.name, profiles.id), '[]'::jsonb) AS items
        FROM (${publicProfile} ORDER BY c.name, c.id LIMIT ${query.pageSize}
              OFFSET ${(query.page - 1) * query.pageSize}) profiles`;
      return { value: pageResult(row.items, row.total, query, item => profileDTO(item)), nextMs: row.nextMs };
    });
  }
  function detail(id, query) {
    return cache.read(['designer', id, query], 300, async () => {
      const [row] = await db.$queryRaw`
        SELECT to_jsonb(profile) AS designer, projects.*
        FROM (${publicProfile} AND c.id = ${id}) profile
        CROSS JOIN (${projectPage({ ...query, creatorId: id })}) projects`;
      if (!row) throw new HttpError(404, 'Không tìm thấy Designer.', 'DESIGNER_NOT_FOUND');
      return { value: { designer: profileDTO(row.designer), projects: pageDTO(row, query) }, nextMs: row.nextMs };
    });
  }
  return { own, update: (userId, input) => catalogWrite(db, update(userId, input)), list, detail };
}

module.exports = { createDesignerService, ownedCreator };
