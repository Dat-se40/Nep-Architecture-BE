const { test } = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { publicSrcSet, refreshVariants, createVariants, inlineImages } = require('../services/image-variants');
const { uploadProjectImage } = require('../services/media');

// Isolated credentials and in-memory S3 stubs. Never fetch real media.
process.env.R2_MEDIA_BUCKET = 'public-test';
process.env.R2_PUBLIC_BASE_URL = 'https://cdn.example';
process.env.R2_MEDIA_PREFIX = 'nep';
process.env.R2_PRIVATE_MEDIA_BUCKET = 'public-test';
process.env.R2_PRIVATE_MEDIA_PREFIX = 'nep-private';
const id = '11111111-1111-4111-a111-111111111111';
const original = { bucket: 'public-test', objectKey: 'nep/projects/' + id + '.webp' };
const fixture = () => sharp({ create: { width: 1100, height: 660, channels: 3,
  noise: { type: 'gaussian', mean: 128, sigma: 60 } } }).webp({ quality: 90 }).toBuffer();

test('upload creates only smaller, proportional immutable variants, never overwriting keys', async () => {
  const puts = [];
  const client = { send: async command => { puts.push(command.input); } };
  let row;
  const db = { image: { create: async ({ data }) => { row = { ...data, id: 9n }; return row; } } };
  const uploaded = await uploadProjectImage(db, { buffer: await fixture() }, { alt: 'Test' }, client);
  assert.equal(puts.length, 3);
  assert.equal(puts[0].Key, row.objectKey);
  assert.equal(uploaded.url, 'https://cdn.example/' + row.objectKey);
  assert.ok(publicSrcSet(row).includes(uploaded.url + ' 1100w'));
  for (const [i, put] of puts.entries()) {
    const info = await sharp(put.Body).metadata();
    assert.equal(info.width, [1100, 400, 800][i]);
    assert.equal(info.height, info.width * 0.6);
    assert.equal(put.IfNoneMatch, '*');
    assert.equal(put.ContentType, 'image/webp');
    assert.match(put.CacheControl, /immutable/);
    if (i) assert.ok(put.Body.length < puts[0].Body.length);
  }
});

test('private and unrelated objects cannot be included in the public variants', async () => {
  const client = { send: () => assert.fail('no storage call') };
  for (const image of [{ ...original, bucket: 'private' }, { ...original, objectKey: 'nep-private/' + id + '.webp' }]) {
    assert.equal(publicSrcSet(image), undefined);
    await assert.rejects(createVariants(client, image, Buffer.alloc(0)), /public project/);
  }
  const url = 'https://cdn.example/' + original.objectKey;
  const references = inlineImages('![a](' + url + ') ![b](' + url.replace('cdn.', 'other.') + ')');
  assert.deepEqual([...references.keys()], [url]);
});

test('index follows pagination, drops removed files and skips existing derivatives on rerun', async () => {
  const keys = [400, 800].map(w => 'nep/variants/v1/' + id + '/1100-' + w + '.webp');
  const existing = new Map(keys.map(Key => [Key, { Key, Size: 123 }]));
  const client = { send: async cmd => {
    const page = cmd.input.ContinuationToken ? 1 : 0;
    return { Contents: [existing.get(keys[page])], NextContinuationToken: page ? undefined : 'two' };
  } };
  await refreshVariants(client);
  assert.match(publicSrcSet(original), /400w, .*800w, .*1100w/);
  const result = await createVariants({ send: () => assert.fail('unexpected write') }, original, await fixture(), { existing });
  assert.deepEqual(result, []);
  await refreshVariants({ send: async () => ({ Contents: [] }) });
  assert.equal(publicSrcSet(original), undefined);
});

test('a refresh keeps uploads that finished while the listing was in progress', async () => {
  const pending = Promise.withResolvers();
  const reading = refreshVariants({ send: () => pending.promise });
  await createVariants({ send: async () => ({}) }, original, await fixture());
  pending.resolve({ Contents: [] });
  await reading;
  assert.match(publicSrcSet(original), /400w, .*800w, .*1100w/);
  await refreshVariants({ send: async () => ({ Contents: [] }) });
  assert.equal(publicSrcSet(original), undefined);
});
