const { z } = require('zod');
const projects = require('./projects');

const id = z.uuid();
const short = z.string().trim().min(1).max(120);
const httpsUrl = z.url().max(2048).refine(value => new URL(value).protocol === 'https:', 'Chỉ chấp nhận URL HTTPS.');
const optionalUrl = httpsUrl.nullable().optional();
const application = z.object({
  applicantName: z.string().trim().min(2).max(120),
  displayName: z.string().trim().min(2).max(200),
  email: z.email().max(254), kind: short, city: short,
  specialties: z.array(short).min(1).max(20),
  description: z.string().trim().min(30).max(5000),
  experience: z.string().trim().min(1).max(3000),
  portfolioUrl: httpsUrl, websiteUrl: optionalUrl.default(null),
  motivation: z.string().trim().min(20).max(3000),
}).strict();
const reason = z.object({ reason: z.string().trim().min(1).max(2000) }).strict();
const empty = z.object({}).strict();
const pagingFields = { page: z.coerce.number().int().min(1).max(10000).default(1), pageSize: z.coerce.number().int().min(1).max(50).default(20) };
const paging = z.object(pagingFields).strict();
const projectList = paging.extend({ view: z.literal('reviews').optional() });
const applicationQueue = z.object({ ...pagingFields, status: z.enum(['pending', 'approved', 'rejected']).optional() }).strict();
const requestQueue = z.object({ ...pagingFields, status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional() }).strict();
const profile = z.object({
  displayName: z.string().trim().min(2).max(200).optional(),
  bio: z.string().trim().max(1000).optional(),
  description: z.string().trim().max(5000).nullable().optional(),
  philosophy: z.string().trim().max(5000).nullable().optional(),
  kind: short.optional(), city: short.optional(),
  specialties: z.array(short).max(20).optional(),
  websiteUrl: optionalUrl, portfolioUrl: optionalUrl,
  socials: z.object({ instagram: optionalUrl, facebook: optionalUrl, linkedin: optionalUrl, behance: optionalUrl }).strict().optional(),
  contactEmail: z.email().max(254).nullable().optional(),
  publicContact: z.object({ email: z.boolean() }).strict().optional(),
  avatarAssetId: id.nullable().optional(), coverAssetId: id.nullable().optional(),
}).strict().refine(value => Object.keys(value).length > 0, 'Chưa có thông tin cần cập nhật.');

// Incomplete private drafts are allowed. Publishing validates the complete snapshot.
const draftFields = {
  name: z.string().trim().max(200), type: z.string().trim().max(120),
  style: z.string().trim().max(120), city: z.string().trim().max(120),
  area: projects.createProject.shape.area, floors: projects.createProject.shape.floors,
  beds: projects.createProject.shape.beds, year: projects.createProject.shape.year,
  story: z.string().max(30000).nullable(), imageIds: z.array(id).max(30).refine(ids => new Set(ids).size === ids.length, 'Ảnh không được lặp lại.'),
};
const draft = z.object(draftFields).partial().strict();
const createDraft = draft.extend({ slug: projects.slug });
const updateDraft = draft.refine(value => Object.keys(value).length > 0, 'Chưa có thông tin cần cập nhật.');
const publishable = z.object({
  ...draftFields, name: z.string().trim().min(2).max(200), type: short, style: short, city: short,
  story: z.string().trim().min(30).max(30000),
  imageIds: draftFields.imageIds.refine(ids => ids.length > 0, 'Cần ít nhất một ảnh.'),
});
const submission = publishable.extend({ slug: projects.slug }).strict();
const inbox = paging.extend({
  category: z.enum(['applications', 'publish', 'contact']).optional(),
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled', 'new', 'handled']).optional(),
});
const contact = z.object({
  name: z.string().trim().min(2).max(80).regex(/^[^\r\n\0]+$/, 'Họ tên không hợp lệ.'),
  email: z.string().trim().max(254).email('Địa chỉ email không hợp lệ.'),
  subject: z.enum(['Hợp tác nội dung', 'Cập nhật thông tin công trình', 'Bản quyền hình ảnh', 'Góp ý về Nép', 'Khác']),
  message: z.string().trim().min(10).max(3000).regex(/^[^\0]+$/, 'Lời nhắn không hợp lệ.'),
}).strict();
const contactId = z.string().regex(/^[1-9]\d{0,18}$/).transform(BigInt).refine(value => value <= 9223372036854775807n);
const metadata = z.object({ alt: z.string().trim().max(300).default(''), credit: z.string().trim().max(500).default('') }).strict();

module.exports = { submission, inbox, contact, contactId, id, application, reason, empty, paging, projectList, applicationQueue, requestQueue, profile, createDraft, updateDraft, publishable, metadata };
