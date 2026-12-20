const { catalogWrite } = require('../lib/public-cache');
const HttpError = require('../lib/http-error');
const { randomUUID } = require('node:crypto');

function applicationDTO(row) {
  return { id: row.id, ...row.data, status: row.status, creatorId: row.creatorId,
    reviewerId: row.reviewerId, reviewReason: row.reviewReason,
    submittedAt: row.submittedAt.toISOString(), reviewedAt: row.reviewedAt?.toISOString() || null,
    updatedAt: row.updatedAt.toISOString() };
}

function pageResult(rows, total, query, mapper = applicationDTO) {
  return { items: rows.map(mapper), total, page: query.page, pageSize: query.pageSize, totalPages: Math.ceil(total / query.pageSize) };
}

function createApplicationService(db) {
  async function submit(userId, data) {
    return db.$transaction(async tx => {
      if (await tx.creator.findUnique({ where: { authUserId: userId }, select: { id: true } })) {
        throw new HttpError(409, 'Tài khoản đã có hồ sơ Designer.', 'ALREADY_DESIGNER');
      }
      return applicationDTO(await tx.designerApplication.create({ data: { authUserId: userId, data } }));
    });
  }

  async function own(userId, query) {
    const where = { authUserId: userId };
    const [rows, count] = await db.$transaction([
      db.designerApplication.findMany({ where, orderBy: [{ submittedAt: 'desc' }, { id: 'asc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
      db.designerApplication.count({ where }),
    ], { isolationLevel: 'RepeatableRead' });
    return pageResult(rows, count, query);
  }

  async function queue(query) {
    const where = query.status ? { status: query.status } : {};
    const [rows, count] = await db.$transaction([
      db.designerApplication.findMany({ where, orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
      db.designerApplication.count({ where }),
    ], { isolationLevel: 'RepeatableRead' });
    return pageResult(rows, count, query, row => ({ id: row.id, applicantName: row.data.applicantName,
      displayName: row.data.displayName, city: row.data.city, kind: row.data.kind, status: row.status,
      submittedAt: row.submittedAt.toISOString() }));
  }

  async function detail(id) {
    const row = await db.designerApplication.findUnique({ where: { id } });
    if (!row) throw new HttpError(404, 'Không tìm thấy hồ sơ đăng ký.', 'APPLICATION_NOT_FOUND');
    return applicationDTO(row);
  }

  async function decide(id, reviewerId, decision, reason) {
    return db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM nep.designer_applications WHERE id = ${id}::uuid FOR UPDATE`;
      const row = await tx.designerApplication.findUnique({ where: { id } });
      if (!row) throw new HttpError(404, 'Không tìm thấy hồ sơ đăng ký.', 'APPLICATION_NOT_FOUND');
      if (row.status === decision) return applicationDTO(row);
      if (row.status !== 'pending') throw new HttpError(409, 'Hồ sơ này đã được quyết định.', 'INVALID_APPLICATION_STATE');
      let creatorId = null;
      if (decision === 'approved') {
        const data = row.data;
        const creator = await tx.creator.upsert({
          where: { authUserId: row.authUserId }, update: {},
          create: { id: `designer-${randomUUID()}`, authUserId: row.authUserId, name: data.displayName,
            city: data.city, kind: data.kind, description: data.description, tags: data.specialties,
            contactEmail: data.email, websiteUrl: data.websiteUrl || null, portfolioUrl: data.portfolioUrl },
        });
        creatorId = creator.id;
      }
      const result = await tx.designerApplication.update({ where: { id }, data: {
        status: decision, creatorId, reviewerId, reviewReason: decision === 'rejected' ? reason : null, reviewedAt: new Date(),
      } });
      return applicationDTO(result);
    });
  }

  return { submit, own, queue, detail, decide: (...args) => catalogWrite(db, decide(...args)) };
}

module.exports = { createApplicationService, pageResult };
