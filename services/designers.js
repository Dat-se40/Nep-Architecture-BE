const HttpError = require('../lib/http-error');
const { publicImageUrl } = require('../configuration/r2');
const { publicCreatorWhere, publishedWhere } = require('../lib/visibility');
const { materializeAsset } = require('./designer-media');
const { projectDTO } = require('./projects');
const { pageResult } = require('./designer-applications');

const profileInclude = { avatar: { include: { designerAsset: { select: { id: true } } } }, cover: { include: { designerAsset: { select: { id: true } } } } };
function profileDTO(row, own = false) {
  return { id: row.id, displayName: row.name, kind: row.kind, city: row.city, bio: row.bio,
    description: row.description, philosophy: row.philosophy, specialties: row.tags,
    websiteUrl: row.websiteUrl, portfolioUrl: row.portfolioUrl, socials: row.socials,
    avatarUrl: row.avatar ? publicImageUrl(row.avatar) : null, coverUrl: row.cover ? publicImageUrl(row.cover) : null,
    ...(own ? { contactEmail: row.contactEmail, publicContact: { email: row.showEmail },
      avatarAssetId: row.avatar?.designerAsset?.id || null, coverAssetId: row.cover?.designerAsset?.id || null }
      : row.showEmail ? { contactEmail: row.contactEmail } : {}),
  };
}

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
  async function list(query) {
    const where = publicCreatorWhere();
    const [rows, total] = await db.$transaction([
      db.creator.findMany({ where, include: profileInclude, orderBy: [{ name: 'asc' }, { id: 'asc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
      db.creator.count({ where }),
    ], { isolationLevel: 'RepeatableRead' });
    return pageResult(rows, total, query, row => profileDTO(row));
  }
  async function detail(id, query) {
    return db.$transaction(async tx => {
      const row = await tx.creator.findFirst({ where: { id, ...publicCreatorWhere() }, include: profileInclude });
      if (!row) throw new HttpError(404, 'Không tìm thấy Designer.', 'DESIGNER_NOT_FOUND');
      const where = { creatorId: id, ...publishedWhere() };
      const projects = await tx.project.findMany({ where, include: { creator: { select: { id: true, name: true, city: true, kind: true } }, images: { orderBy: { position: 'asc' }, include: { image: true } } }, orderBy: [{ publishedAt: 'desc' }, { slug: 'asc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize });
      return { designer: profileDTO(row), projects: pageResult(projects, await tx.project.count({ where }), query, projectDTO) };
    }, { isolationLevel: 'RepeatableRead' });
  }
  return { own, update, list, detail };
}

module.exports = { createDesignerService, ownedCreator };
