const express = require('express');
const publicJson = require('../middleware/public-json');
const multer = require('multer');
const authenticate = require('../middleware/authenticate');
const requireAdmin = require('../middleware/require-admin');
const requireDesigner = require('../middleware/require-designer');
const rateLimit = require('../middleware/user-rate-limit');
const v = require('../validation/designer');
const { slug } = require('../validation/projects');
const { createApplicationService } = require('../services/designer-applications');
const { createDesignerService } = require('../services/designers');
const { createDesignerProjectService } = require('../services/designer-projects');
const reviewInbox = require('../services/review-inbox');
const designerNotifications = require('../services/designer-notifications');
const media = require('../services/designer-media');
const HttpError = require('../lib/http-error');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 2 } });
const noStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
const emptyBody = req => v.empty.parse(req.body === undefined ? {} : req.body);
const sendImage = async (res, asset, reader) => {
  const result = await reader(asset);
  res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Type': result.mime });
  res.send(result.buffer);
};

function createDesignerRouters(db, supabase, resolveRole, storage = {}) {
  const apps = createApplicationService(db);
  const profiles = createDesignerService(db);
  const projects = createDesignerProjectService(db);
  const auth = authenticate(supabase), designer = requireDesigner(resolveRole), admin = requireAdmin(resolveRole);
  const reader = storage.readObject || media.readObject;
  const uploader = storage.uploadPrivateImage || media.uploadPrivateImage;

  const contactMessages = express.Router();
  contactMessages.post('/', noStore, rateLimit({ limit: 5, keyFor: req => req.ip }), async (req, res) => {
    await db.contactMessage.create({ data: v.contact.parse(req.body), select: { id: true } });
    res.status(201).json({ received: true });
  });

  const applications = express.Router();
  applications.use(noStore, auth);
  applications.post('/', rateLimit({ limit: 5, windowMs: 3600000 }), async (req, res) => res.status(201).json({ application: await apps.submit(req.user.id, v.application.parse(req.body)) }));
  applications.get('/me', async (req, res) => res.json(await apps.own(req.user.id, v.paging.parse(req.query))));

  const designers = express.Router();
  designers.use(noStore);
  designers.get('/me', auth, designer, async (req, res) => res.json({ designer: await profiles.own(req.user.id) }));
  designers.patch('/me', auth, designer, async (req, res) => res.json({ designer: await profiles.update(req.user.id, v.profile.parse(req.body)) }));
  designers.get('/', publicJson, async (req, res) => res.json(await profiles.list(v.paging.parse(req.query))));
  designers.get('/:id', publicJson, async (req, res) => res.json(await profiles.detail(slug.parse(req.params.id), v.paging.parse(req.query))));

  const workspace = express.Router();
  workspace.use(noStore, auth, designer);
  workspace.get('/notifications', async (req, res) => res.json(await designerNotifications(db, req.user.id)));
  workspace.post('/projects/submit', rateLimit(), async (req, res) => {
    const project = await projects.create(req.user.id, v.submission.parse(req.body), { submitNow: true });
    res.status(201).json({ project });
  });
  workspace.post('/projects', async (req, res) => res.status(201).json({ project: await projects.create(req.user.id, v.createDraft.parse(req.body)) }));
  workspace.get('/projects', async (req, res) => res.json(await projects.list(req.user.id, v.projectList.parse(req.query))));
  workspace.get('/projects/:id', async (req, res) => res.json({ project: await projects.detail(req.user.id, v.id.parse(req.params.id)) }));
  workspace.patch('/projects/:id', async (req, res) => res.json({ project: await projects.update(req.user.id, v.id.parse(req.params.id), v.updateDraft.parse(req.body)) }));
  workspace.delete('/projects/:id', async (req, res) => { emptyBody(req); res.json({ project: await projects.hide(req.user.id, v.id.parse(req.params.id), true) }); });
  workspace.post('/projects/:id/publish-requests', rateLimit(), async (req, res) => { emptyBody(req); res.status(201).json({ request: await projects.submit(req.user.id, v.id.parse(req.params.id)) }); });
  workspace.get('/projects/:id/publish-requests', async (req, res) => res.json(await projects.history(req.user.id, v.id.parse(req.params.id), v.paging.parse(req.query))));
  workspace.post('/projects/:id/unpublish', async (req, res) => { emptyBody(req); res.json({ project: await projects.hide(req.user.id, v.id.parse(req.params.id)) }); });
  workspace.post('/media/images', rateLimit({ limit: 30 }), upload.single('image'), async (req, res) => res.status(201).json({ asset: await uploader(db, req.user.id, req.file, v.metadata.parse(req.body)) }));
  workspace.get('/media/:id', async (req, res) => sendImage(res, await media.privateAsset(db, v.id.parse(req.params.id), req.user.id), reader));

  const administration = express.Router();
  administration.use(['/review-inbox', '/designer-applications', '/publish-requests', '/designer-media', '/contact-messages'], noStore, auth, admin);
  administration.get('/contact-messages/:id', async (req, res) => {
    const row = await db.contactMessage.findUniqueOrThrow({ where: { id: v.contactId.parse(req.params.id) } });
    res.json({ contact: { ...row, id: String(row.id) } });
  });
  administration.post('/contact-messages/:id/handle', async (req, res) => {
    emptyBody(req);
    const id = v.contactId.parse(req.params.id);
    await db.contactMessage.updateMany({ where: { id, handledAt: null }, data: { handledAt: new Date() } });
    res.json(await db.contactMessage.findUniqueOrThrow({ where: { id }, select: { handledAt: true } }));
  });
  administration.get('/review-inbox', async (req, res) => res.json(await reviewInbox(db, v.inbox.parse(req.query))));
  administration.get('/designer-applications', async (req, res) => res.json(await apps.queue(v.applicationQueue.parse(req.query))));
  administration.get('/designer-applications/:id', async (req, res) => res.json({ application: await apps.detail(v.id.parse(req.params.id)) }));
  administration.post('/designer-applications/:id/approve', async (req, res) => { emptyBody(req); res.json({ application: await apps.decide(v.id.parse(req.params.id), req.user.id, 'approved') }); });
  administration.post('/designer-applications/:id/reject', async (req, res) => res.json({ application: await apps.decide(v.id.parse(req.params.id), req.user.id, 'rejected', v.reason.parse(req.body).reason) }));
  administration.get('/publish-requests', async (req, res) => res.json(await projects.queue(v.requestQueue.parse(req.query))));
  administration.get('/publish-requests/:id', async (req, res) => res.json({ request: await projects.requestDetail(v.id.parse(req.params.id)) }));
  administration.post('/publish-requests/:id/approve', async (req, res) => { emptyBody(req); res.json({ request: await projects.decide(v.id.parse(req.params.id), req.user.id, 'approved') }); });
  administration.post('/publish-requests/:id/reject', async (req, res) => res.json({ request: await projects.decide(v.id.parse(req.params.id), req.user.id, 'rejected', v.reason.parse(req.body).reason) }));
  administration.get('/designer-media/:id', async (req, res) => sendImage(res, await media.privateAsset(db, v.id.parse(req.params.id), req.user.id, true), reader));

  const publicMedia = express.Router();
  publicMedia.use(noStore);
  publicMedia.get('/approved/:id', async (req, res) => {
    const id = req.params.id;
    if (!/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n) throw new HttpError(422, 'ID ảnh không hợp lệ.', 'VALIDATION_ERROR');
    await sendImage(res, await media.approvedAsset(db, BigInt(id)), reader);
  });
  return { contactMessages, applications, designers, workspace, administration, publicMedia };
}

module.exports = createDesignerRouters;
