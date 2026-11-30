require('./environment');
const { S3Client } = require('@aws-sdk/client-s3');

function r2Config() {
  return {
    accountId: process.env.R2_ACCOUNT_ID,
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    bucket: process.env.R2_MEDIA_BUCKET || 'nep-media',
    prefix: (process.env.R2_MEDIA_PREFIX || '').trim().replace(/^\/+|\/+$/g, ''),
    publicBaseUrl: process.env.R2_PUBLIC_BASE_URL?.replace(/\/+$/, ''),
    endpoint: process.env.R2_ENDPOINT,
    privateBucket: process.env.R2_PRIVATE_MEDIA_BUCKET,
    privatePrefix: (process.env.R2_PRIVATE_MEDIA_PREFIX || 'designer').trim().replace(/^\/+|\/+$/g, ''),
    allowSharedDesignerBucket: process.env.R2_DESIGNER_MEDIA_ALLOW_SHARED_BUCKET === 'true',
    apiBaseUrl: (process.env.API_PUBLIC_URL || '').replace(/\/+$/, ''),
  };
}

function isR2Configured() {
  const config = r2Config();
  return Boolean(config.accountId && config.accessKeyId && config.secretAccessKey && config.bucket && config.publicBaseUrl);
}

let client;
function getStorageClient() {
  const config = r2Config();
  if (!config.accountId || !config.accessKeyId || !config.secretAccessKey) return null;
  if (!client) {
    client = new S3Client({
      region: 'auto',
      endpoint: config.endpoint || `https://${config.accountId}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      requestHandler: { requestTimeout: 15000, connectionTimeout: 10000 },
    });
  }
  return client;
}

function getR2Client() {
  return isR2Configured() ? getStorageClient() : null;
}

function isPrivateStorageConfigured() {
  const config = r2Config();
  const usableBucket = config.privateBucket && (config.privateBucket !== config.bucket || (config.allowSharedDesignerBucket && config.privatePrefix));
  return Boolean(usableBucket && config.accountId && config.accessKeyId && config.secretAccessKey);
}

function publicImageUrl(image) {
  const config = r2Config();
  const designerObject = config.privateBucket && image.bucket === config.privateBucket &&
    (config.privateBucket !== config.bucket || (config.privatePrefix && image.objectKey.startsWith(`${config.privatePrefix}/`)));
  if (designerObject) {
    return `${config.apiBaseUrl}/api/media/approved/${image.id}`;
  }
  if (!config.publicBaseUrl || image.bucket !== config.bucket) return null;
  return `${config.publicBaseUrl}/${image.objectKey.split('/').map(encodeURIComponent).join('/')}`;
}

module.exports = { r2Config, isR2Configured, getR2Client, getStorageClient, isPrivateStorageConfigured, publicImageUrl };
