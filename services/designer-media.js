const { randomUUID } = require('node:crypto');
const { PutObjectCommand, DeleteObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { encodeImage } = require('./image-processing');
const { r2Config, getStorageClient, isPrivateStorageConfigured } = require('../configuration/r2');
const { publishedWhere, publicCreatorWhere } = require('../lib/visibility');
const HttpError = require('../lib/http-error');

function assetDTO(asset) {
  return { id: asset.id, mime: asset.mime, bytes: asset.bytes.toString(), alt: asset.alt,
    credit: asset.credit, createdAt: asset.createdAt.toISOString() };
}

async function uploadPrivateImage(db, userId, file, metadata, client = getStorageClient()) {
  if (!client || !isPrivateStorageConfigured()) throw new HttpError(503, 'Chưa cấu hình kho ảnh Designer.', 'PRIVATE_STORAGE_UNAVAILABLE');
  if (!file) throw new HttpError(422, 'Bạn chưa chọn ảnh.', 'IMAGE_REQUIRED', { image: ['Cần một tệp ảnh.'] });
  const buffer = await encodeImage(file.buffer);
  const config = r2Config();
  const objectKey = [config.privatePrefix, userId, `${randomUUID()}.webp`].filter(Boolean).join('/');
  try {
    await client.send(new PutObjectCommand({ Bucket: config.privateBucket, Key: objectKey, Body: buffer, ContentType: 'image/webp', CacheControl: 'private, no-store' }));
  } catch { throw new HttpError(502, 'Không tải được ảnh Designer.', 'STORAGE_ERROR'); }
  try {
    return assetDTO(await db.designerAsset.create({ data: { authUserId: userId, bucket: config.privateBucket, objectKey, mime: 'image/webp', bytes: BigInt(buffer.length), ...metadata } }));
  } catch (error) {
    try { await client.send(new DeleteObjectCommand({ Bucket: config.privateBucket, Key: objectKey })); }
    catch { console.error('Could not clean up a private upload.'); }
    throw error;
  }
}

async function readObject(asset, client = getStorageClient()) {
  if (!client || !isPrivateStorageConfigured() || asset.bucket !== r2Config().privateBucket) {
    throw new HttpError(503, 'Kho ảnh Designer chưa sẵn sàng.', 'PRIVATE_STORAGE_UNAVAILABLE');
  }
  try {
    const result = await client.send(new GetObjectCommand({ Bucket: asset.bucket, Key: asset.objectKey }));
    return { buffer: Buffer.from(await result.Body.transformToByteArray()), mime: asset.mime };
  } catch { throw new HttpError(502, 'Không đọc được ảnh.', 'STORAGE_ERROR'); }
}

async function privateAsset(db, id, userId, admin = false) {
  const asset = await db.designerAsset.findFirst({ where: { id, ...(admin ? {} : { authUserId: userId }) } });
  if (!asset) throw new HttpError(404, 'Không tìm thấy ảnh.', 'ASSET_NOT_FOUND');
  return asset;
}

async function validateAssets(tx, ids, userId) {
  if (!ids.length) return;
  const count = await tx.designerAsset.count({ where: { id: { in: ids }, authUserId: userId } });
  if (count !== ids.length) throw new HttpError(422, 'Ảnh không tồn tại hoặc không thuộc tài khoản.', 'INVALID_ASSET', { imageIds: ['Chỉ dùng ảnh do chính bạn upload.'] });
}

// Approval only creates a public reference; the configured object stays in place.
// The API checks publication even when deployment opts into a shared public bucket.
async function materializeAsset(tx, id, userId) {
  await tx.$queryRaw`SELECT id FROM nep.designer_assets WHERE id = ${id}::uuid FOR UPDATE`;
  const asset = await privateAsset(tx, id, userId);
  if (asset.publicImageId) return asset.publicImageId;
  const image = await tx.image.create({ data: { bucket: asset.bucket, objectKey: asset.objectKey,
    mime: asset.mime, bytes: asset.bytes, alt: asset.alt, credit: asset.credit } });
  await tx.designerAsset.update({ where: { id }, data: { publicImageId: image.id } });
  return image.id;
}

async function approvedAsset(db, imageId) {
  const image = await db.image.findFirst({ where: { id: imageId, designerAsset: { isNot: null }, OR: [
    { projectImages: { some: { project: publishedWhere() } } },
    { creators: { some: publicCreatorWhere() } },
    { creatorAvatars: { some: publicCreatorWhere() } },
  ] } });
  if (!image) throw new HttpError(404, 'Không tìm thấy ảnh công khai.', 'ASSET_NOT_FOUND');
  return image;
}

module.exports = { assetDTO, uploadPrivateImage, readObject, privateAsset, validateAssets, materializeAsset, approvedAsset };
