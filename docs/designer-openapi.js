const { z } = require('zod');
const v = require('../validation/designer');
const ref = name => ({ $ref: `#/components/schemas/${name}` });
const obj = (required, optional = {}) => ({ type: 'object', properties: { ...required, ...optional }, required: Object.keys(required) });
const str = { type: 'string' }, uuid = { type: 'string', format: 'uuid' };
const nullable = { type: ['string', 'null'] }, time = { type: 'string', format: 'date-time' };
const arr = items => ({ type: 'array', items });
const json = schema => ({ 'application/json': { schema } });
const bearer = [{ bearerAuth: [] }];
const schema = validator => { const { $schema, ...result } = z.toJSONSchema(validator, { io: 'input' }); return result; };
const body = name => ({ required: true, content: json(ref(name)) });
const response = (name, description = 'Thành công.') => ({ description, content: json(ref(name)) });
const wrapped = (key, name) => ({ description: 'Trạng thái đã được commit.', content: json(obj({ [key]: ref(name) })) });
const errors = Object.fromEntries(Object.entries({
  400: 'JSON hoặc multipart không hợp lệ.', 401: 'Thiếu hoặc hết hạn bearer token.',
  403: 'Không có role yêu cầu.', 404: 'Không tồn tại hoặc tài nguyên riêng tư của người khác.',
  409: 'Trùng yêu cầu đang hoạt động, slug đã có hoặc trạng thái không cho phép.',
  413: 'Dữ liệu hoặc ảnh vượt giới hạn.', 422: 'Lỗi trường dữ liệu; xem fields.',
  429: 'Quá nhiều yêu cầu; xem Retry-After.', 500: 'Lỗi máy chủ.',
  502: 'Không đọc/ghi được object storage.', 503: 'Xác thực, phân quyền hoặc bucket riêng tư chưa sẵn sàng.',
}).map(([status, description]) => [status, { description, content: json(ref('Error')) }]));
const paging = ['page', 'pageSize'].map(name => ({ name, in: 'query', schema: { type: 'integer', minimum: 1, maximum: name === 'page' ? 10000 : 50, default: name === 'page' ? 1 : 20 } }));
const statusQuery = values => ({ name: 'status', in: 'query', schema: { type: 'string', enum: values } });
const parameter = (name, value = uuid) => ({ name, in: 'path', required: true, schema: value });
const op = (operationId, summary, success, { public: isPublic = false, created = false, ...rest } = {}) => ({
  tags: ['Designer workflow'], operationId, summary, ...(isPublic ? {} : { security: bearer }),
  ...rest, responses: { [created ? 201 : 200]: success, ...errors },
});
const paged = item => obj({ items: arr(ref(item)), total: { type: 'integer' }, page: { type: 'integer' }, pageSize: { type: 'integer' }, totalPages: { type: 'integer' } });
const applicationProperties = schema(v.application).properties;
const review = { status: str, reviewerId: { ...nullable, format: 'uuid' }, reviewReason: nullable,
  submittedAt: time, reviewedAt: { type: ['string', 'null'], format: 'date-time' } };
const projectFields = schema(v.publishable).properties;
const draftFields = schema(v.updateDraft).properties;
const profileFields = {
  id: str, displayName: str, kind: nullable, city: nullable, bio: str, description: nullable,
  philosophy: nullable, specialties: arr(str), websiteUrl: nullable, portfolioUrl: nullable,
  socials: { type: 'object', properties: schema(v.profile).properties.socials.properties },
  avatarUrl: nullable, coverUrl: nullable,
};
const applicationSummary = obj({ id: uuid, applicantName: str, displayName: str, city: str, kind: str, status: str, submittedAt: time });
const requestSummary = obj({ id: uuid, projectId: uuid, slug: str, name: str, creator: obj({ id: str, name: str }), version: { type: 'integer' }, status: str, submittedAt: time });

module.exports = {
  schemas: {
    DesignerApplicationInput: schema(v.application), DesignerReviewReason: schema(v.reason),
    DesignerProfileInput: schema(v.profile), DesignerDraftInput: schema(v.createDraft), DesignerDraftPatch: schema(v.updateDraft),
    DesignerApplication: obj({ id: uuid, ...applicationProperties, ...review, creatorId: nullable, updatedAt: time }),
    DesignerApplicationSummary: applicationSummary,
    DesignerApplicationList: paged('DesignerApplication'), DesignerApplicationQueue: paged('DesignerApplicationSummary'),
    DesignerProfile: obj(profileFields, { coverSrcSet: str, contactEmail: { ...nullable, description: 'Chỉ có khi Designer chủ động công khai email.' } }),
    OwnedDesignerProfile: obj({ ...profileFields, contactEmail: nullable, publicContact: obj({ email: { type: 'boolean' } }), avatarAssetId: { ...nullable, format: 'uuid' }, coverAssetId: { ...nullable, format: 'uuid' } }, { coverSrcSet: str }),
    DesignerList: paged('DesignerProfile'),
    DesignerDetail: obj({ designer: ref('DesignerProfile'), projects: ref('ProjectList') }),
    PublishRequest: obj({ id: uuid, projectId: uuid, version: { type: 'integer' }, snapshot: obj(projectFields), ...review }),
    ProjectSubmission: schema(v.submission),
    ContactInput: schema(v.contact),
    ContactReceipt: obj({ received: { type: 'boolean' } }),
    ContactMessage: obj({ id: str, name: str, email: str, subject: nullable, message: str, createdAt: time, handledAt: review.reviewedAt }),
    ContactHandled: obj({ handledAt: time }),
    InboxItem: obj({ id: str, category: { type: 'string', enum: ['applications', 'publish', 'contact'] }, title: str, author: str, city: nullable, submittedAt: time, status: str }),
    ReviewInbox: paged('InboxItem'),
    DesignerNotifications: obj({ items: arr(obj({
      id: uuid, projectId: { ...nullable, format: 'uuid' }, title: str,
      version: { type: ['integer', 'null'] }, status: str, reason: nullable, occurredAt: time
    })) }),
    PublishRequestSummary: requestSummary, PublishRequestList: paged('PublishRequest'), PublishRequestQueue: paged('PublishRequestSummary'),
    PublishRequestDetail: { allOf: [ref('PublishRequest'), obj({ slug: str, creator: obj({ id: str, name: str }) })] },
    DesignerDraft: {
      ...obj({ id: uuid, slug: str, ...draftFields, status: { type: 'string', enum: ['draft', 'pending', 'published', 'rejected', 'unpublished', 'archived'] },
        version: { type: 'integer' }, lastPublishedVersion: { type: ['integer', 'null'] }, hasUnpublishedChanges: { type: 'boolean' },
        publicationStatus: { type: 'string', enum: ['draft', 'published', 'archived'] }, publishedAt: { ...nullable, format: 'date-time' }, createdAt: time, updatedAt: time }),
      properties: { id: uuid, slug: str, ...draftFields, status: str, version: { type: 'integer' }, lastPublishedVersion: { type: ['integer', 'null'] },
        hasUnpublishedChanges: { type: 'boolean' }, publicationStatus: str, publishedAt: { ...nullable, format: 'date-time' }, createdAt: time, updatedAt: time,
        requests: arr(ref('PublishRequest')), events: arr(obj({ id: uuid, action: str, createdAt: time })) },
    },
    DesignerDraftList: paged('DesignerDraft'),
    DesignerAsset: obj({ id: uuid, mime: str, bytes: { type: 'string', pattern: '^[0-9]+$' }, alt: str, credit: str, createdAt: time }),
  },
  paths: {
    '/api/designer/notifications': { get: op('designerNotifications', 'Designer xem 20 cập nhật xét duyệt gần nhất của mình', response('DesignerNotifications')) },
    '/api/designer-applications': { post: op('submitDesignerApplication', 'Nộp hoặc gửi lại hồ sơ Designer', wrapped('application', 'DesignerApplication'), {
      created: true, requestBody: body('DesignerApplicationInput'), description: 'Tạo một phiên bản mới sau khi bị từ chối. Một tài khoản chỉ có một hồ sơ pending/approved. Không cấp role khi nộp. Giới hạn 5 lần/giờ/tài khoản/mỗi server process.',
    }) },
    '/api/designer-applications/me': { get: op('getOwnDesignerApplications', 'Lịch sử hồ sơ của tài khoản hiện tại', response('DesignerApplicationList'), { parameters: paging }) },
    '/api/admin/designer-applications': { get: op('listDesignerApplications', 'Admin: hàng đợi hồ sơ Designer', response('DesignerApplicationQueue'), { parameters: [...paging, statusQuery(['pending', 'approved', 'rejected'])] }) },
    '/api/admin/designer-applications/{id}': { parameters: [parameter('id')], get: op('getDesignerApplication', 'Admin: chi tiết hồ sơ đăng ký', wrapped('application', 'DesignerApplication')) },
    '/api/admin/designer-applications/{id}/approve': { parameters: [parameter('id')], post: op('approveDesignerApplication', 'Admin: duyệt và liên kết Creator', wrapped('application', 'DesignerApplication'), {
      description: 'Transaction tạo/liên kết Creator của đúng tài khoản và duyệt hồ sơ. Gọi lặp trả quyết định đã commit; quyết định ngược trả 409. Không tự nhận Creator cũ theo tên/email.',
    }) },
    '/api/admin/designer-applications/{id}/reject': { parameters: [parameter('id')], post: op('rejectDesignerApplication', 'Admin: từ chối hồ sơ', wrapped('application', 'DesignerApplication'), { requestBody: body('DesignerReviewReason') }) },
    '/api/designers/me': {
      get: op('getOwnDesignerProfile', 'Designer: hồ sơ của mình', wrapped('designer', 'OwnedDesignerProfile')),
      patch: op('updateOwnDesignerProfile', 'Designer: cập nhật hồ sơ', wrapped('designer', 'OwnedDesignerProfile'), { requestBody: body('DesignerProfileInput'), description: 'Chỉ nhận các trường cho phép. Avatar/cover phải là UUID ảnh do chính tài khoản upload. Email riêng tư mặc định; publicContact.email=true mới công khai.' }),
    },
    '/api/designers': { get: op('listPublicDesigners', 'Danh sách Designer công khai', response('DesignerList'), { public: true, parameters: paging, description: 'Designer đã duyệt và Creator biên tập cũ đang có công trình công khai. Không yêu cầu bearer token.' }) },
    '/api/designers/{id}': { parameters: [parameter('id', str)], get: op('getPublicDesigner', 'Hồ sơ công khai và công trình đã đăng', response('DesignerDetail'), { public: true, parameters: paging, description: 'id là Creator ID dạng slug. projects được phân trang riêng theo page/pageSize. Không trả draft, archived hoặc hẹn đăng chưa tới ngày.' }) },
    '/api/designer/projects/submit': { post: op('submitNewProject', 'Designer: tạo công trình và gửi duyệt', wrapped('project', 'DesignerDraft'), { created: true, requestBody: body('ProjectSubmission') }) },
    '/api/contact-messages': { post: op('sendContactMessage', 'Gửi lời nhắn đến ban biên tập', response('ContactReceipt'), { public: true, created: true, requestBody: body('ContactInput') }) },
    '/api/admin/contact-messages/{id}': { parameters: [parameter('id', str)], get: op('getContactMessage', 'Admin xem lời nhắn', wrapped('contact', 'ContactMessage')) },
    '/api/admin/contact-messages/{id}/handle': { parameters: [parameter('id', str)], post: op('handleContactMessage', 'Admin đánh dấu đã xử lý', response('ContactHandled')) },
    '/api/admin/review-inbox': { get: op('reviewInbox', 'Admin: hộp thư duyệt', response('ReviewInbox'), { parameters: [...paging, statusQuery(['pending', 'approved', 'rejected', 'cancelled', 'new', 'handled']), { name: 'category', in: 'query', schema: { type: 'string', enum: ['applications', 'publish', 'contact'] } }] }) },
    '/api/designer/projects': {
      get: op('listOwnDesignerProjects', 'Designer: danh sách dự án của mình', response('DesignerDraftList'), { parameters: [...paging,
        { name: 'view', in: 'query', schema: { type: 'string', enum: ['reviews'] }, description: 'Lọc công trình chờ duyệt, đã đăng hoặc bị từ chối trước khi phân trang.' }] }),
      post: op('createOwnDesignerProject', 'Designer: tạo draft riêng tư', wrapped('project', 'DesignerDraft'), { created: true, requestBody: body('DesignerDraftInput'), description: 'slug cố định và duy nhất. Các nội dung khác có thể bổ sung sau. imageIds là UUID DesignerAsset, khác ID ảnh Admin. Không tạo Project công khai.' }),
    },
    '/api/designer/projects/{id}': { parameters: [parameter('id')],
      get: op('getOwnDesignerProject', 'Designer: chi tiết draft', wrapped('project', 'DesignerDraft'), { description: 'id là UUID của DesignerProject, không phải slug Project. Kèm tối đa 50 request và 50 sự kiện gần nhất. status là trạng thái workflow; publicationStatus mô tả bản công khai.' }),
      patch: op('updateOwnDesignerProject', 'Designer: sửa draft', wrapped('project', 'DesignerDraft'), { requestBody: body('DesignerDraftPatch'), description: 'Tăng version. Có thể sửa khi pending, nhưng snapshot đã gửi duyệt không thay đổi. Không nhận role, owner, creatorId, slug, status, publishedAt.' }),
      delete: op('archiveOwnDesignerProject', 'Designer: lưu trữ dự án', wrapped('project', 'DesignerDraft'), { description: 'Gỡ bản công khai và hủy request pending. Giữ dữ liệu, lịch sử và media; draft archived không được sửa/gửi duyệt tiếp.' }),
    },
    '/api/designer/projects/{id}/publish-requests': { parameters: [parameter('id')],
      post: op('requestDesignerPublication', 'Designer: gửi phiên bản hiện tại để duyệt', wrapped('request', 'PublishRequest'), { created: true, description: 'Cần tên, loại hình, phong cách, thành phố, story tối thiểu 30 ký tự và ít nhất một ảnh của mình. Lưu snapshot bất biến; một request pending/dự án. Giới hạn 10 lần/10 phút/tài khoản/process.' }),
      get: op('listOwnPublishRequests', 'Designer: lịch sử gửi duyệt của dự án', response('PublishRequestList'), { parameters: paging }),
    },
    '/api/designer/projects/{id}/unpublish': { parameters: [parameter('id')], post: op('unpublishOwnDesignerProject', 'Designer: gỡ công khai ngay', wrapped('project', 'DesignerDraft'), { description: 'Gỡ khỏi tất cả query công khai, hủy request pending và ghi audit event. Giữ revision và media. Đăng lại bắt buộc tạo publish request mới.' }) },
    '/api/admin/publish-requests': { get: op('listPublishRequests', 'Admin: hàng đợi duyệt xuất bản', response('PublishRequestQueue'), { parameters: [...paging, statusQuery(['pending', 'approved', 'rejected', 'cancelled'])] }) },
    '/api/admin/publish-requests/{id}': { parameters: [parameter('id')], get: op('getPublishRequest', 'Admin: chi tiết snapshot gửi duyệt', wrapped('request', 'PublishRequestDetail')) },
    '/api/admin/publish-requests/{id}/approve': { parameters: [parameter('id')], post: op('approvePublishRequest', 'Admin: xuất bản snapshot đã duyệt', wrapped('request', 'PublishRequest'), { description: 'Transaction cập nhật Project, gallery, quyền phục vụ media và quyết định. Retry không tạo bản sao và không đăng lại một dự án đã bị gỡ sau đó.' }) },
    '/api/admin/publish-requests/{id}/reject': { parameters: [parameter('id')], post: op('rejectPublishRequest', 'Admin: từ chối phiên bản gửi duyệt', wrapped('request', 'PublishRequest'), { requestBody: body('DesignerReviewReason'), description: 'Giữ nguyên phiên bản công khai được duyệt trước đó.' }) },
    '/api/designer/media/images': { post: op('uploadDesignerImage', 'Designer: upload ảnh', wrapped('asset', 'DesignerAsset'), {
      created: true, description: 'Tối đa 10 MiB/40 megapixel, JPG/PNG/WebP/AVIF tĩnh, chuyển WebP tối đa 2560 px. Trả UUID ảnh, không trả public URL. Giới hạn 30 lần/10 phút/tài khoản/process.',
      requestBody: { required: true, content: { 'multipart/form-data': { schema: { type: 'object', required: ['image'], additionalProperties: false, properties: { image: { type: 'string', format: 'binary' }, alt: { type: 'string', maxLength: 300 }, credit: { type: 'string', maxLength: 500 } } } } } },
    }) },
    ...Object.fromEntries([
      ['/api/designer/media/{id}', 'readOwnDesignerImage', 'Designer: đọc ảnh của mình', false],
      ['/api/admin/designer-media/{id}', 'reviewPrivateDesignerImage', 'Admin: đọc ảnh riêng tư để duyệt', false],
      ['/api/media/approved/{id}', 'readApprovedDesignerImage', 'Đọc ảnh được phép công khai', true],
    ].map(([path, operationId, summary, isPublic]) => [path, { parameters: [parameter('id', isPublic ? { type: 'string', pattern: '^[1-9][0-9]{0,18}$' } : uuid)], get: op(operationId, summary,
      { description: 'WebP; Cache-Control: private, no-store.', content: { 'image/webp': { schema: { type: 'string', format: 'binary' } } } },
      { public: isPublic, description: isPublic ? 'ID số của Image do server trả trong URL công khai. Chỉ đọc được nếu đang thuộc Project đã đăng tới hạn hoặc avatar/cover của Creator công khai. Ảnh gỡ khỏi mọi nội dung công khai trả 404.' : 'ID là UUID DesignerAsset. Phải gửi bearer token; không dùng trực tiếp trong thẻ img không có header xác thực.' }) } ])),
  },
};
