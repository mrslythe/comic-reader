// Turns a CBR/CBZ archive into page images stored in IndexedDB.
import { Archive } from '../vendor/libarchive/libarchive.js';
import * as db from './db.js';

Archive.init({ workerUrl: new URL('../vendor/libarchive/worker-bundle.js', import.meta.url).href });

const IMAGE_TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', jxl: 'image/jxl',
};

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function cleanTitle(filename) {
  return filename.replace(/\.(cbr|cbz|rar|zip)$/i, '').replace(/[_]+/g, ' ').trim();
}

async function imageSize(blob) {
  if (self.createImageBitmap) {
    try {
      const bmp = await createImageBitmap(blob);
      const size = [bmp.width, bmp.height];
      bmp.close?.();
      return size;
    } catch { /* fall back below */ }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return [img.naturalWidth, img.naturalHeight];
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function makeCover(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = 320;
    const h = Math.round((img.naturalHeight / img.naturalWidth) * w);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').drawImage(img, 0, 0, w, h);
    return await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8));
  } catch {
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * @param {Blob} archiveBlob
 * @param {{id:string, name:string, source:string, driveId?:string}} info
 * @param {(msg:string, fraction:number)=>void} onProgress
 */
export async function importComic(archiveBlob, info, onProgress = () => {}) {
  onProgress('Opening archive…', 0);
  const file = archiveBlob instanceof File ? archiveBlob : new File([archiveBlob], info.name);
  const archive = await Archive.open(file);
  if (await archive.hasEncryptedData()) throw new Error('This comic is password protected.');

  onProgress('Unpacking…', 0.05);
  const tree = await archive.extractFiles();

  // The result is a nested object: { "folder": { "page1.jpg": File }, ... }
  const entries = [];
  const walk = (node, prefix) => {
    for (const [name, value] of Object.entries(node)) {
      if (value instanceof Blob) entries.push({ file: value, path: prefix + name });
      else if (value && typeof value === 'object') walk(value, prefix + name + '/');
    }
  };
  walk(tree, '');

  const pages = entries
    .filter(({ path }) => {
      const parts = path.split('/');
      const base = parts[parts.length - 1];
      if (base.startsWith('.') || parts.includes('__MACOSX')) return false;
      return IMAGE_TYPES[base.split('.').pop().toLowerCase()];
    })
    .sort((a, b) => collator.compare(a.path, b.path));

  if (!pages.length) throw new Error('No images found inside this file.');

  // Remove any older copy first so page counts never mix.
  await db.deleteComic(info.id);

  const dims = [];
  const batch = [];
  let start = 0;
  for (let i = 0; i < pages.length; i++) {
    const ext = pages[i].path.split('.').pop().toLowerCase();
    const blob = new Blob([pages[i].file], { type: IMAGE_TYPES[ext] });
    try { dims.push(await imageSize(blob)); } catch { dims.push([1000, 1500]); }
    batch.push(blob);
    if (batch.length === 10 || i === pages.length - 1) {
      await db.putPages(info.id, batch, start);
      start += batch.length;
      batch.length = 0;
    }
    onProgress(`Saving pages… ${i + 1} / ${pages.length}`, 0.1 + 0.9 * ((i + 1) / pages.length));
  }

  const cover = await makeCover(await db.getPage(info.id, 0));
  const comic = {
    id: info.id,
    name: cleanTitle(info.name),
    fileName: info.name,
    source: info.source,
    driveId: info.driveId || null,
    size: archiveBlob.size,
    pageCount: pages.length,
    dims,
    cover,
    page: 0,
    mode: null,
    fit: null,
    addedAt: Date.now(),
    lastReadAt: 0,
  };
  await db.putComic(comic);
  return comic;
}
