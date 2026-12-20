const { GetObjectCommand } = require('@aws-sdk/client-s3');
const { getR2Client, r2Config } = require('../configuration/r2');
const { publicId, createVariants, listKeys, projects, prefix, inlineImages, variantIndex, widths } = require('../services/image-variants');
const db = require('../configuration/database');

async function run() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== '--apply')) throw Error('Use --apply or no arguments');
  const apply = args[0] === '--apply';
  const client = getR2Client();
  if (!client) throw Error('Missing public R2 configuration');
  const bucket = r2Config().bucket;
  const rows = await db.$queryRaw`
    SELECT i.object_key AS "objectKey", i.bucket, i.bytes::int AS bytes,
      EXISTS (SELECT 1 FROM nep.project_images pi JOIN nep.projects p ON pi.project_slug = p.slug
        WHERE pi.image_id = i.id AND p.status = 'published' AND p.published_at <= now()) AS gallery,
      EXISTS (SELECT 1 FROM nep.articles a WHERE a.cover_id = i.id
        AND a.status = 'published' AND a.published_at <= now()) AS journal
    FROM nep.images i WHERE i.bucket = ${bucket} AND i.mime = 'image/webp'
      AND NOT EXISTS (SELECT 1 FROM nep.designer_assets d WHERE d.public_image_id = i.id)
    ORDER BY i.id`;
  const posts = await db.$queryRaw`SELECT sections->0->>'markdown' AS content FROM nep.articles
    WHERE status = 'published' AND published_at <= now()`;
  const inline = new Set(posts.flatMap(post => [...inlineImages(post.content).values()].map(i => i.objectKey)));
  const selected = rows.filter(row => (row.gallery || row.journal || inline.has(row.objectKey)) && publicId(row));
  const before = await listKeys(client, projects());
  const existing = await listKeys(client, prefix());
  const complete = new Set();
  for (const [id, entry] of variantIndex(existing)) {
    if (widths.every(w => w >= entry.original || entry.widths.includes(w))) complete.add(id);
  }
  for (const row of selected) {
    if (before.get(row.objectKey)?.Size !== row.bytes) throw Error('Source size mismatch. Stop before upload.');
  }
  console.log({ apply, selected: selected.length, gallery: selected.filter(r => r.gallery).length,
    bytes: selected.reduce((n,r) => n+r.bytes,0), existing: existing.size });
  let cursor = 0, done = 0, failed = 0;
  const written = [];
  async function worker() {
    while (cursor < selected.length) {
      const row = selected[cursor++];
      if (complete.has(publicId(row))) { done++; continue; }
      try {
        const result = await client.send(new GetObjectCommand({
          Bucket: bucket, Key: row.objectKey, IfMatch: before.get(row.objectKey).ETag,
        }));
        const buffer = Buffer.from(await result.Body.transformToByteArray());
        if (buffer.length !== row.bytes) throw Error('Incomplete source');
        await createVariants(client, row, buffer, { existing, dryRun: !apply, written });
      } catch (error) {
        failed++;
        console.error('Failed', publicId(row), error.name, error.$metadata?.httpStatusCode || error.message.slice(0,80));
        if (failed >= 4) { cursor = selected.length; return; }
      }
      if (++done % 25 === 0) console.log(done, '/', selected.length, 'variants', written.length);
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  const after = await listKeys(client, projects());
  const changed = [...before].filter(([key, item]) => after.get(key)?.ETag !== item.ETag || after.get(key)?.Size !== item.Size);
  const stored = apply ? await listKeys(client, prefix()) : existing;
  const missing = apply ? written.filter(r => stored.get(r.key)?.Size !== r.bytes).length : 0;
  console.log({ done, failed, [apply ? 'created' : 'wouldCreate']: written.length, missing, originalCount: before.size,
    changed: changed.length, stored: stored.size, storedBytes: [...stored.values()].reduce((n,x) => n+x.Size,0) });
  if (failed || changed.length || missing || done !== selected.length) process.exitCode = 1;
}

run().catch(error => {
  console.error(error.code || error.name, error.$metadata?.httpStatusCode || error.message.slice(0,100));
  process.exitCode = 1;
}).finally(() => { getR2Client()?.destroy(); return db.$disconnect(); });
