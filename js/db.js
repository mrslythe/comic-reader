// Small IndexedDB wrapper.
// comics: { id, name, source, driveId, size, pageCount, dims: [[w,h]...], cover: Blob,
//           page, mode, fit, addedAt, lastReadAt }
// pages:  { key: `${comicId}:${index}`, blob }

const DB_NAME = 'panels';
const DB_VERSION = 1;
let dbPromise;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('comics')) db.createObjectStore('comics', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('pages')) db.createObjectStore('pages', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getComic(id) {
  const db = await open();
  return request(db.transaction('comics').objectStore('comics').get(id));
}

export async function allComics() {
  const db = await open();
  return request(db.transaction('comics').objectStore('comics').getAll());
}

export async function putComic(comic) {
  const db = await open();
  const tx = db.transaction('comics', 'readwrite');
  tx.objectStore('comics').put(comic);
  return done(tx);
}

export async function updateComic(id, patch) {
  const db = await open();
  const tx = db.transaction('comics', 'readwrite');
  const store = tx.objectStore('comics');
  const current = await request(store.get(id));
  if (current) store.put({ ...current, ...patch });
  return done(tx);
}

export async function putPages(comicId, blobs, startIndex = 0) {
  const db = await open();
  const tx = db.transaction('pages', 'readwrite');
  const store = tx.objectStore('pages');
  blobs.forEach((blob, i) => store.put({ key: `${comicId}:${startIndex + i}`, blob }));
  return done(tx);
}

export async function getPage(comicId, index) {
  const db = await open();
  const row = await request(db.transaction('pages').objectStore('pages').get(`${comicId}:${index}`));
  return row ? row.blob : null;
}

export async function deleteComic(id) {
  const db = await open();
  const tx = db.transaction(['comics', 'pages'], 'readwrite');
  tx.objectStore('comics').delete(id);
  // Page keys are "id:0", "id:1", ... ';' sorts right after ':' so this range covers them all.
  tx.objectStore('pages').delete(IDBKeyRange.bound(`${id}:`, `${id};`, false, true));
  return done(tx);
}

export async function clearAll() {
  const db = await open();
  const tx = db.transaction(['comics', 'pages'], 'readwrite');
  tx.objectStore('comics').clear();
  tx.objectStore('pages').clear();
  return done(tx);
}
