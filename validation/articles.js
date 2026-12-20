const { z } = require('zod');
const { slug } = require('./projects');

const article = z.object({
  slug,
  title: z.string().trim().min(1).max(200),
  category: z.string().trim().min(1).max(80),
  excerpt: z.string().trim().max(500),
  content: z.string().trim().max(50000),
  coverId: z.string().regex(/^[1-9]\d{0,18}$/).refine(id => /^\d{1,19}$/.test(id) && BigInt(id) <= 9223372036854775807n).nullable(),
  status: z.enum(['draft', 'published']),
}).strict().superRefine((data, ctx) => {
  if (data.status !== 'published') return;
  if (!data.excerpt) ctx.addIssue({ code: 'custom', path: ['excerpt'], message: 'Thêm mô tả ngắn trước khi đăng.' });
  if (!data.content) ctx.addIssue({ code: 'custom', path: ['content'], message: 'Nhập nội dung trước khi đăng.' });
});

module.exports = { article, slug };
