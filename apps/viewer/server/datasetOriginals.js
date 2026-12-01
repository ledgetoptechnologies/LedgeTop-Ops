'use strict';

// Original photos of a dataset, streamed as one ZIP (stored, ZIP64, data descriptors) so any
// size works without temporary files. Every file is checked against its recorded SHA-256 while
// it streams; a mismatch aborts the response, so a changed photo never arrives as a valid archive.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { safeRelativePath } = require('./processingSecurity');

const PHOTO = /\.(?:jpe?g|png|tiff?|dng)$/i;

// WebODM imports keep the photos at the dataset root and their products under assets/.
function originalFiles(dataset, folder = '') {
  const prefix = folder ? `${folder}/` : '';
  return (dataset?.files || []).filter(file => file.processingRole === 'image' && PHOTO.test(file.relativePath)
    && (dataset.sourceType !== 'webodm' || !file.relativePath.includes('/'))
    && file.relativePath.startsWith(prefix));
}

function originalsFolder(value) {
  if (value === undefined || value === '') return '';
  const folder = typeof value === 'string' ? safeRelativePath(value) : null;
  return folder && folder === value ? folder : null;
}

function originalsFileName(dataset, folder) {
  const name = `${dataset.displayName}${folder ? `-${folder}` : ''}`.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120);
  return `${name || 'dataset'}-originals.zip`;
}

function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

const u16 = value => { const b = Buffer.alloc(2); b.writeUInt16LE(value); return b; };
const u32 = value => { const b = Buffer.alloc(4); b.writeUInt32LE(value >>> 0); return b; };
const u64 = value => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; };
const FLAGS = 0x0808; // data descriptor + UTF-8 names

async function* zipEntries(root, files, signal) {
  const central = [];
  let offset = 0;
  for (const file of files) {
    if (signal?.aborted) throw Object.assign(new Error('download cancelled'), { code: 'ABORT_ERR' });
    const absolute = path.join(root, ...file.relativePath.split('/'));
    const handle = await fs.promises.open(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== file.byteSize) throw Object.assign(new Error('original photo changed'), { code: 'original_changed' });
      const name = Buffer.from(file.relativePath), stamp = dosDateTime(stat.mtime);
      const local = Buffer.concat([u32(0x04034b50), u16(45), u16(FLAGS), u16(0), u16(stamp.time), u16(stamp.date), u32(0),
        u32(0xffffffff), u32(0xffffffff), u16(name.length), u16(20), name, u16(1), u16(16), u64(0), u64(0)]);
      yield local;
      let crc = 0, size = 0;
      const hash = crypto.createHash('sha256');
      for await (const chunk of handle.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 })) {
        crc = zlib.crc32(chunk, crc); size += chunk.length; hash.update(chunk);
        yield chunk;
      }
      if (size !== file.byteSize || hash.digest('hex') !== file.sha256) throw Object.assign(new Error('original photo changed'), { code: 'original_changed' });
      yield Buffer.concat([u32(0x08074b50), u32(crc), u64(size), u64(size)]);
      central.push(Buffer.concat([u32(0x02014b50), u16((3 << 8) | 45), u16(45), u16(FLAGS), u16(0), u16(stamp.time), u16(stamp.date),
        u32(crc), u32(0xffffffff), u32(0xffffffff), u16(name.length), u16(28), u16(0), u16(0), u16(0), u32((0o100644 << 16) >>> 0),
        u32(0xffffffff), name, u16(1), u16(24), u64(size), u64(size), u64(offset)]));
      offset += local.length + size + 24;
    } finally { await handle.close(); }
  }
  const directory = Buffer.concat(central);
  yield directory;
  yield Buffer.concat([u32(0x06064b50), u64(44), u16((3 << 8) | 45), u16(45), u32(0), u32(0), u64(files.length), u64(files.length),
    u64(directory.length), u64(offset)]);
  yield Buffer.concat([u32(0x07064b50), u32(0), u64(offset + directory.length), u32(1)]);
  // Real values where they fit; the ZIP64 record above carries them when they do not.
  const count = Math.min(files.length, 0xffff), size32 = Math.min(directory.length, 0xffffffff), offset32 = Math.min(offset, 0xffffffff);
  yield Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(count), u16(count), u32(size32), u32(offset32), u16(0)]);
}

// Exact archive length, so browsers can show progress.
function zipLength(files) {
  return files.reduce((sum, file) => { const name = Buffer.byteLength(file.relativePath); return sum + 30 + name + 20 + file.byteSize + 24 + 46 + name + 28; }, 0) + 56 + 20 + 22;
}

// beforeSend runs after the first photo is opened and checked, right before any byte is sent,
// so a revocation while that file was opened still stops the download.
async function sendOriginalsZip(res, { root, dataset, files, folder = '', signal = null, beforeSend = null }) {
  const entries = zipEntries(root, files, signal), first = await entries.next();
  let allowed;
  try { allowed = !beforeSend || await beforeSend(); } catch (error) {
    try { await entries.return(); } catch { /* the revalidation error is the one to report */ }
    throw error;
  }
  if (!allowed) { await entries.return(); return; }
  res.status(200).set({
    'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
    'Content-Type': 'application/zip', 'Content-Length': String(zipLength(files)),
    'Content-Disposition': `attachment; filename="${originalsFileName(dataset, folder)}"`,
  });
  await pipeline(Readable.from((async function* () { if (!first.done) yield first.value; yield* entries; })()), res);
}

module.exports = { originalFiles, originalsFolder, originalsFileName, sendOriginalsZip, zipEntries, zipLength };
