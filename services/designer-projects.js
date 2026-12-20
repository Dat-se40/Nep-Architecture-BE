const { catalogWrite } = require('../lib/public-cache');
const HttpError = require('../lib/http-error');
const validation = require('../validation/designer');
const { ownedCreator } = require('./designers');
const { validateAssets, materializeAsset } = require('./designer-media');
const { pageResult } = require('./designer-applications');

const includeDraft = { publicProject: { select: { status: true, publishedAt: true } } };
function requestDTO(row) {
  return { id: row.id, projectId: row.projectId, version: row.version, snapshot: row.snapshot,
    status: row.status, reviewerId: row.reviewerId, reviewReason: row.reviewReason,
    submittedAt: row.submittedAt.toISOString(), reviewedAt: row.reviewedAt?.toISOString() || null };
}
function draftDTO(row) {
  return { id: row.id, slug: row.slug, ...row.data, status: row.status, version: row.version,
    lastPublishedVersion: row.lastPublishedVersion, hasUnpublishedChanges: row.version !== row.lastPublishedVersion,
    publicationStatus: row.publicProject?.status || 'draft', publishedAt: row.publicProject?.publishedAt?.toISOString() || null,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    ...(row.requests ? { requests: row.requests.map(requestDTO) } : {}),
    ...(row.events ? { events: row.events.map(event => ({ id: event.id, action: event.action, createdAt: event.createdAt.toISOString() })) } : {}),
  };
}
const notFound = () => new HttpError(404, 'Không tìm thấy dự án.', 'PROJECT_NOT_FOUND');
async function lockProject(tx, id, userId) {
  if (userId) {
    await tx.$queryRaw`SELECT p.id FROM nep.designer_projects p JOIN nep.creators c ON c.id = p.creator_id
      WHERE p.id = ${id}::uuid AND c.auth_user_id = ${userId}::uuid FOR UPDATE OF p`;
  } else {
    await tx.$queryRaw`SELECT id FROM nep.designer_projects WHERE id = ${id}::uuid FOR UPDATE`;
  }
}
async function event(tx, projectId, actorId, action) {
  await tx.designerProjectEvent.create({ data: { projectId, actorId, action } });
}

function createDesignerProjectService(db) {
  async function own(tx, id, userId) {
    const row = await tx.designerProject.findFirst({ where: { id, creator: { authUserId: userId } }, include: includeDraft });
    if (!row) throw notFound();
    return row;
  }
  async function create(userId, input, { submitNow = false } = {}) {
    return db.$transaction(async tx => {
      const creator = await ownedCreator(tx, userId);
      if (await tx.project.findUnique({ where: { slug: input.slug }, select: { slug: true } })) {
        throw new HttpError(409, 'Slug đã được dùng cho công trình khác.', 'SLUG_TAKEN');
      }
      const { slug, ...fields } = input;
      const data = submitNow ? validation.publishable.parse(fields) : { name: '', type: '', style: '', city: '', area: null, floors: null, beds: null, year: null, story: '', imageIds: [], ...fields };
      await validateAssets(tx, data.imageIds, userId);
      const row = await tx.designerProject.create({ data: { creatorId: creator.id, slug, data, status: submitNow ? 'pending' : 'draft' }, include: includeDraft });
      await event(tx, row.id, userId, 'created');
      if (submitNow) {
        await tx.publishRequest.create({ data: { projectId: row.id, version: row.version, snapshot: data } });
        await event(tx, row.id, userId, 'submitted');
      }
      return draftDTO(row);
    });
  }
  async function list(userId, query) {
    const where = { creator: { authUserId: userId } };
    if (query.view === 'reviews') where.status = { in: ['pending', 'published', 'rejected'] };
    const [rows, count] = await db.$transaction([
      db.designerProject.findMany({ where, include: includeDraft, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
      db.designerProject.count({ where }),
    ], { isolationLevel: 'RepeatableRead' });
    return pageResult(rows, count, query, draftDTO);
  }
  async function detail(userId, id) {
    const row = await db.designerProject.findFirst({ where: { id, creator: { authUserId: userId } }, include: {
      ...includeDraft, requests: { orderBy: [{ submittedAt: 'desc' }, { id: 'asc' }], take: 50 },
      events: { orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: 50 },
    } });
    if (!row) throw notFound();
    return draftDTO(row);
  }
  async function update(userId, id, input) {
    return db.$transaction(async tx => {
      await lockProject(tx, id, userId);
      const row = await own(tx, id, userId);
      if (row.status === 'archived') throw new HttpError(409, 'Dự án đã lưu trữ.', 'PROJECT_ARCHIVED');
      if (input.imageIds) await validateAssets(tx, input.imageIds, userId);
      const updated = await tx.designerProject.update({ where: { id }, data: { data: { ...row.data, ...input }, version: { increment: 1 } }, include: includeDraft });
      await event(tx, id, userId, 'updated');
      return draftDTO(updated);
    });
  }
  async function submit(userId, id) {
    return db.$transaction(async tx => {
      await lockProject(tx, id, userId);
      const row = await own(tx, id, userId);
      if (row.status === 'archived') throw new HttpError(409, 'Dự án đã lưu trữ.', 'PROJECT_ARCHIVED');
      if (row.publicProject?.status === 'published' && row.version === row.lastPublishedVersion) {
        throw new HttpError(409, 'Phiên bản này đã được xuất bản.', 'ALREADY_PUBLISHED');
      }
      if (await tx.publishRequest.findFirst({ where: { projectId: id, status: 'pending' }, select: { id: true } })) {
        throw new HttpError(409, 'Dự án đã có yêu cầu đang chờ duyệt.', 'ACTIVE_PUBLISH_REQUEST');
      }
      const snapshot = validation.publishable.parse(row.data);
      await validateAssets(tx, snapshot.imageIds, userId);
      const request = await tx.publishRequest.create({ data: { projectId: id, version: row.version, snapshot } });
      await tx.designerProject.update({ where: { id }, data: { status: 'pending' } });
      await event(tx, id, userId, 'submitted');
      return requestDTO(request);
    });
  }
  async function history(userId, id, query) {
    return db.$transaction(async tx => {
      await own(tx, id, userId);
      const where = { projectId: id };
      const rows = await tx.publishRequest.findMany({ where, orderBy: [{ submittedAt: 'desc' }, { id: 'asc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize });
      return pageResult(rows, await tx.publishRequest.count({ where }), query, requestDTO);
    }, { isolationLevel: 'RepeatableRead' });
  }
  async function hide(userId, id, archive = false) {
    return db.$transaction(async tx => {
      await lockProject(tx, id, userId);
      const row = await own(tx, id, userId);
      if (row.status === 'archived' && !archive) throw new HttpError(409, 'Dự án đã lưu trữ.', 'PROJECT_ARCHIVED');
      const state = archive ? 'archived' : 'unpublished';
      if (row.status === state && row.publicProject?.status !== 'published') return draftDTO(row);
      await tx.publishRequest.updateMany({ where: { projectId: id, status: 'pending' }, data: { status: 'cancelled', reviewedAt: new Date() } });
      if (row.publicProjectSlug) await tx.project.update({ where: { slug: row.publicProjectSlug }, data: { status: 'archived' } });
      const updated = await tx.designerProject.update({ where: { id }, data: { status: state }, include: includeDraft });
      await event(tx, id, userId, archive ? 'archived' : 'unpublished');
      return draftDTO(updated);
    });
  }
  async function queue(query) {
    const where = query.status ? { status: query.status } : {};
    const [rows, count] = await db.$transaction([
      db.publishRequest.findMany({ where, include: { project: { select: { slug: true, creator: { select: { id: true, name: true } } } } }, orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
      db.publishRequest.count({ where }),
    ], { isolationLevel: 'RepeatableRead' });
    return pageResult(rows, count, query, row => ({ id: row.id, projectId: row.projectId, slug: row.project.slug,
      name: row.snapshot.name, creator: row.project.creator, version: row.version, status: row.status, submittedAt: row.submittedAt.toISOString() }));
  }
  async function requestDetail(id) {
    const row = await db.publishRequest.findUnique({ where: { id }, include: { project: { select: { slug: true, creator: { select: { id: true, name: true } } } } } });
    if (!row) throw new HttpError(404, 'Không tìm thấy yêu cầu duyệt.', 'PUBLISH_REQUEST_NOT_FOUND');
    return { ...requestDTO(row), slug: row.project.slug, creator: row.project.creator };
  }
  async function decide(id, reviewerId, decision, reason) {
    return db.$transaction(async tx => {
      const initial = await tx.publishRequest.findUnique({ where: { id }, select: { projectId: true } });
      if (!initial) throw new HttpError(404, 'Không tìm thấy yêu cầu duyệt.', 'PUBLISH_REQUEST_NOT_FOUND');
      // Every draft mutation and decision takes this same lock, including unpublish.
      await lockProject(tx, initial.projectId);
      const request = await tx.publishRequest.findUnique({ where: { id } });
      if (request.status === decision) return requestDTO(request);
      if (request.status !== 'pending') throw new HttpError(409, 'Yêu cầu không còn chờ duyệt.', 'INVALID_REVIEW_STATE');
      const project = await tx.designerProject.findUnique({ where: { id: initial.projectId }, include: { creator: true } });
      if (decision === 'approved') {
        const snapshot = validation.publishable.parse(request.snapshot);
        await ownedCreator(tx, project.creator.authUserId);
        await validateAssets(tx, snapshot.imageIds, project.creator.authUserId);
        const publicImages = new Map();
        for (const assetId of [...snapshot.imageIds].sort()) {
          publicImages.set(assetId, await materializeAsset(tx, assetId, project.creator.authUserId));
        }
        const { imageIds, ...fields } = snapshot;
        const existing = await tx.project.findUnique({ where: { slug: project.slug }, select: { slug: true } });
        if (existing && project.publicProjectSlug !== existing.slug) throw new HttpError(409, 'Slug đã được dùng cho công trình khác.', 'SLUG_TAKEN');
        const data = { ...fields, creatorId: project.creatorId, status: 'published', publishedAt: new Date(),
          images: { ...(existing ? { deleteMany: {} } : {}), create: imageIds.map((assetId, position) => ({ position, imageId: publicImages.get(assetId) })) } };
        if (existing) await tx.project.update({ where: { slug: project.slug }, data });
        else await tx.project.create({ data: { slug: project.slug, ...data } });
        await tx.designerProject.update({ where: { id: project.id }, data: { status: 'published', publicProjectSlug: project.slug, lastPublishedVersion: request.version } });
      } else {
        // The previous approved Project and its gallery stay unchanged on rejection.
        await tx.designerProject.update({ where: { id: project.id }, data: { status: 'rejected' } });
      }
      const result = await tx.publishRequest.update({ where: { id }, data: { status: decision, reviewerId,
        reviewReason: decision === 'rejected' ? reason : null, reviewedAt: new Date() } });
      await event(tx, project.id, reviewerId, decision);
      return requestDTO(result);
    }, { timeout: 15000 });
  }
  return {
    create, list, detail, update, submit, history, queue, requestDetail,
    hide: (...args) => catalogWrite(db, hide(...args)),
    decide: (...args) => catalogWrite(db, decide(...args)),
  };
}

module.exports = { createDesignerProjectService };
