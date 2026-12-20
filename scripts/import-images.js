const fs = require('node:fs/promises');
const path = require('node:path');
const { buffer } = require('node:stream/consumers');
const { createHash } = require('node:crypto');
const yauzl = require('yauzl');
const { encodeImage } = require('../services/image-processing');

function supported(name) {
  return !name.split('/').some(part => part === '__MACOSX' || part.startsWith('.')) &&
    /\.(jpe?g|png|webp|avif)$/i.test(name);
}

// Never unpack archive paths to disk. Only keep the converted images in memory.
async function readImages(source, cover, include) {
  const selected = include && new Set(include);
  const files = [];
  const hashes = new Map();
  const duplicates = new Map();
  const names = new Set();
  let total = 0;
  async function add(name, size, read) {
    if (selected && !selected.has(name)) return;
    if (names.has(name)) throw Error('Tên ảnh bị trùng: ' + name);
    names.add(name);
    total += size;
    if (names.size > 100 || size > 10 * 1024 ** 2 || total > 200 * 1024 ** 2) {
      throw Error('Tối đa 100 tệp, 10 MB mỗi ảnh và tổng cộng 200 MB.');
    }
    const raw = await read();
    const digest = createHash('sha256').update(raw).digest('hex');
    if (hashes.has(digest)) {
      duplicates.set(name, hashes.get(digest));
      return;
    }
    if (files.length === 30) throw Error('Mỗi công trình có tối đa 30 ảnh khác nhau.');
    hashes.set(digest, name);
    try { files.push({ name, bytes: await encodeImage(raw) }); }
    catch (error) { throw Error(name + ': ' + error.message); }
  }
  if ((await fs.stat(source)).isDirectory()) {
    for (const entry of await fs.readdir(source, { withFileTypes: true })) {
      if (!entry.isFile() || !supported(entry.name)) continue;
      const file = path.join(source, entry.name);
      await add(entry.name, (await fs.stat(file)).size, () => fs.readFile(file));
    }
  } else {
    const zip = await yauzl.openPromise(source);
    try {
      if (zip.entryCount > 500) throw Error('ZIP có quá nhiều mục.');
      for await (const entry of zip.eachEntry()) {
        if (!supported(entry.fileName)) continue;
        await add(path.posix.basename(entry.fileName), entry.uncompressedSize,
          async () => buffer(await zip.openReadStreamPromise(entry)));
      }
    } finally { zip.close(); }
  }
  for (const name of selected || []) {
    if (!names.has(name)) throw Error('Thiếu ảnh đã chọn: ' + name);
  }
  if (!files.length) throw Error('Không tìm thấy ảnh hợp lệ.');
  const resolveName = name => duplicates.get(name) || name;
  if (cover && !names.has(cover)) throw Error('Thiếu ảnh bìa: ' + cover);
  files.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
  if (cover) files.unshift(...files.splice(files.findIndex(f => f.name === resolveName(cover)), 1));
  return { files, duplicates, resolveName };
}

module.exports = { readImages };
