const sharp = require('sharp');
const { ListObjectsV2Command, PutObjectCommand } = require('@aws-sdk/client-s3');
const { r2Config, publicImageUrl } = require('../configuration/r2');

const widths = [400, 800, 1600];
const prefix = () => [r2Config().prefix, 'variants/v1/'].filter(Boolean).join('/');
const projects = () => [r2Config().prefix, 'projects/'].filter(Boolean).join('/');
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
let index = new Map();
let uploadRevision = 0;

function publicId(image) {
  const config = r2Config();
  if (!image || image.bucket !== config.bucket || !image.objectKey.startsWith(projects())) return;
  if (config.privateBucket === image.bucket && image.objectKey.startsWith(config.privatePrefix + '/')) return;
  const id = image.objectKey.slice(projects().length, -5);
  if (image.objectKey.endsWith('.webp') && uuid.test(id)) return id;
}

function variantKey(id, originalWidth, width) {
  return prefix() + id + '/' + originalWidth + '-' + width + '.webp';
}

async function listKeys(client, folder) {
  const keys = new Map();
  let token;
  do {
    const page = await client.send(new ListObjectsV2Command({
      Bucket: r2Config().bucket, Prefix: folder, ContinuationToken: token,
    }));
    for (const item of page.Contents || []) keys.set(item.Key, item);
    token = page.NextContinuationToken;
  } while (token);
  return keys;
}

function variantIndex(keys, folder = prefix()) {
  const next = new Map();
  for (const [key, item] of keys) {
    const match = /^([a-f0-9-]+)\/(\d+)-(400|800|1600)\.webp$/i.exec(key.slice(folder.length));
    if (!item.Size || !match || !uuid.test(match[1]) || +match[2] <= +match[3]) continue;
    const [, id, original, width] = match;
    if (!next.has(id)) next.set(id, { original: +original, widths: [] });
    next.get(id).widths.push(+width);
  }
  for (const entry of next.values()) entry.widths.sort((a, b) => a - b);
  return next;
}

// Index actual objects, without a HEAD per image. Until ready use the original URL.
async function refreshVariants(client) {
  const revision = uploadRevision;
  const previous = index;
  const folder = prefix();
  const next = variantIndex(await listKeys(client, folder), folder);
  // Keep uploads completed while fetching a paginated listing.
  for (const [id, entry] of previous) {
    if (entry.revision > revision) next.set(id, entry);
  }
  const changed = previous.size !== next.size || [...next].some(([id, entry]) => {
    const old = previous.get(id);
    return old?.original !== entry.original || String(old.widths) !== String(entry.widths);
  });
  index = next;
  return changed;
}

function publicSrcSet(image) {
  const id = publicId(image);
  const entry = id && index.get(id);
  const original = entry && publicImageUrl(image);
  if (!original) return undefined;
  const parts = entry.widths.map(width => {
    const url = publicImageUrl({ bucket: image.bucket, objectKey: variantKey(id, entry.original, width) });
    return url + ' ' + width + 'w';
  });
  return [...parts, original + ' ' + entry.original + 'w'].join(', ');
}

// Never enlarge an image, crop it, replace its source, or store a larger encoded copy.
async function createVariants(client, image, buffer, { existing = new Map(), dryRun = false, written = [] } = {}) {
  const id = publicId(image);
  if (!id) throw Error('Expected a public project image');
  const source = sharp(buffer, { limitInputPixels: 40000000 });
  const { width: original, format } = await source.metadata();
  if (format !== 'webp') throw Error('Expected WebP');
  const ready = [];
  for (const width of widths) {
    if (width >= original) break;
    const key = variantKey(id, original, width);
    if (!existing.get(key)?.Size) {
      const data = await source.clone().resize({ width, withoutEnlargement: true })
        .webp({ quality: width === 400 ? 78 : 82 }).toBuffer();
      if (data.length >= buffer.length) continue;
      if (!dryRun) {
        await client.send(new PutObjectCommand({
          Bucket: image.bucket, Key: key, Body: data, IfNoneMatch: '*',
          ContentType: 'image/webp', CacheControl: 'public, max-age=31536000, immutable',
        }));
      }
      written.push({ key, width, bytes: data.length });
    }
    ready.push(width);
  }
  if (!dryRun && ready.length) index.set(id, { original, widths: ready, revision: ++uploadRevision });
  return written;
}

// Only match our own public WebP keys. Never fetch URLs supplied in Markdown.
function inlineImages(markdown) {
  const { bucket } = r2Config();
  const images = new Map();
  for (const match of (markdown || '').matchAll(/!\[[^\]\n]*\]\((https:\/\/[^\s)]+\/([a-f0-9-]{36})\.webp)(?=[\s)])/gi)) {
    const image = { bucket, objectKey: projects() + match[2] + '.webp' };
    if (publicId(image) && publicImageUrl(image) === match[1]) images.set(match[1], image);
  }
  return images;
}

module.exports = { publicId, publicSrcSet, createVariants, refreshVariants, listKeys, prefix, projects, inlineImages, variantIndex, widths };
