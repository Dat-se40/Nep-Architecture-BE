const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { prepare } = require('../scripts/import-content');

test('folder import converts, sorts, deduplicates and validates before publication', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nep-import-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  for (const [name, color] of [['10', 'red'], ['2', 'green'], ['3', 'blue']]) {
    await sharp({ create: { width: 10, height: 10, channels: 3, background: color } }).png().toFile(path.join(dir, name + '.png'));
  }
  await fs.copyFile(path.join(dir, '2.png'), path.join(dir, '4.png'));
  const file = path.join(dir, 'project.json');
  const input = {
    source: 'https://example.org/house', credit: 'Photographer',
    creator: {
      id: 'office', name: 'Office', tags: ['Kiến trúc'], websiteUrl: 'https://example.org/',
      description: 'Văn phòng kiến trúc.', philosophy: 'Gắn kết với thiên nhiên.',
    },
    project: { slug: 'house', name: 'House', type: 'House', city: 'City', style: 'Modern', story: 'Chuyện ngôi nhà.' },
    cover: '10.png', credits: { '3.png': 'Studio' },
  };
  await fs.writeFile(file, JSON.stringify(input));
  const result = await prepare(file, dir);
  assert.deepEqual(result.creator, input.creator);
  assert.equal(result.project.story, input.project.story);
  assert.deepEqual(result.images.map(i => i.name), ['10.png', '2.png', '3.png']);
  assert.equal(result.images[2].metadata.credit, 'Studio');
  assert.equal((await sharp(result.images[0].bytes).metadata()).format, 'webp');
  assert.equal(result.duplicates.size, 1);
  assert.deepEqual(result.posts, []);
  await fs.writeFile(file, JSON.stringify({ ...input, include: ['3.png', '10.png'] }));
  assert.deepEqual((await prepare(file, dir)).images.map(i => i.name), ['10.png', '3.png']);
  await fs.writeFile(file, JSON.stringify({ ...input, include: ['10.png', 'missing.png'] }));
  await assert.rejects(prepare(file, dir), /Thiếu ảnh đã chọn/);
  await fs.writeFile(file, JSON.stringify({ ...input, cover: 'missing.png' }));
  await assert.rejects(prepare(file, dir), /Thiếu ảnh bìa/);
  await fs.writeFile(path.join(dir, 'invalid.jpg'), 'text only');
  await assert.rejects(prepare(file, dir), /invalid.jpg/);
});
