const { randomUUID } = require('node:crypto');
const { encodeImage } = require('./image-processing');
const { createVariants } = require('./image-variants');
const { PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getR2Client, r2Config, publicImageUrl } = require('../configuration/r2');
const HttpError = require('../lib/http-error');

async function storePublicImage(client, buffer, metadata) {
  const { bucket, prefix } = r2Config();
  const objectKey = [prefix, 'projects', `${randomUUID()}.webp`].filter(Boolean).join('/');
  try {
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: objectKey, Body: buffer, IfNoneMatch: '*', ContentType: 'image/webp', CacheControl: 'public, max-age=31536000, immutable' }));
  } catch {
    throw new HttpError(502, 'Không tải được ảnh lên R2. Kiểm tra cấu hình bucket và Access Key.');
  }

  return { bucket, objectKey, mime: 'image/webp', bytes: BigInt(buffer.length), ...metadata };
}

// Run after commit. Failed derivatives must never roll back a valid upload.
async function prepareVariants(client, image, buffer) {
  try {
    await createVariants(client, image, buffer);
  } catch (error) {
    console.warn('Image variants pending. Retry with npm run r2:optimize -- --apply.', error.name);
  }
}

async function uploadProjectImage(db, file, metadata, client = getR2Client()) {
  if (!client) throw new HttpError(503, 'Máy chủ chưa cấu hình lưu trữ ảnh R2.');
  if (!file) throw new HttpError(400, 'Bạn chưa chọn ảnh.');
  const buffer = await encodeImage(file.buffer);
  const data = await storePublicImage(client, buffer, metadata);
  let image;
  try {
    image = await db.image.create({ data });
  } catch (error) {
    try { await client.send(new DeleteObjectCommand({ Bucket: data.bucket, Key: data.objectKey })); }
    catch { console.error('Could not clean up an unreferenced uploaded image.'); }
    throw error;
  }
  await prepareVariants(client, image, buffer);
  return { id: image.id.toString(), url: publicImageUrl(image), alt: image.alt, credit: image.credit };
}

module.exports = { uploadProjectImage, storePublicImage, prepareVariants };
