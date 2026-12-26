import * as db from './db.js';
import * as drive from './drive.js';
import { Reader } from './reader.js';

const VERSION = '1.2.0';
const $ = (id) => document.getElementById(id);
const views = ['library', 'drive', 'settings', 'reader'];

// Importer loads the archive library on first use only.
let importerPromise;
const importer = () => (importerPromise ||= import('./importer.js'));

const settings = {
  get mode() { return localStorage.getItem('panels.mode') || 'paged'; },
  set mode(v) { localStorage.setItem('panels.mode', v); },
  get fit() { return localStorage.getItem('panels.fit') || 'contain'; },
  set fit(v) { localStorage.setItem('panels.fit', v); },
  // Comics opened from Drive: 'all' keeps every one on the phone;
  // a number streams them and keeps only that many recent ones.
  get keep() { return localStorage.getItem('panels.keep') || '3'; },
  set keep(v) { localStorage.setItem('panels.keep', v); },
};

// Reading position of Drive comics, kept after a streamed comic is removed
// so opening it again picks up on the same page.
const progress = {
  all() {
    try { return JSON.parse(localStorage.getItem('panels.progress') || '{}'); } catch { return {}; }
  },
  get(driveId) { return this.all()[driveId] || null; },
  remember(comic) {
    if (!comic?.driveId || !comic.lastReadAt) return;
    const all = this.all();
    all[comic.driveId] = { page: comic.page, pageCount: comic.pageCount, name: comic.name, mode: comic.mode, fit: comic.fit, lastReadAt: comic.lastReadAt };
    localStorage.setItem('panels.progress', JSON.stringify(all));
  },
};

// Remove streamed comics beyond the number to keep. Never removes keepId or the open comic.
async function trimStreamed(keepId) {
  if (settings.keep === 'all') return 0;
  const limit = Math.max(1, parseInt(settings.keep, 10) || 1);
  const streamed = (await db.allComics())
    .filter((c) => c.streamed)
    .sort((a, b) => (b.id === keepId) - (a.id === keepId) || (b.lastReadAt || b.addedAt) - (a.lastReadAt || a.addedAt));
  let removed = 0;
  for (const c of streamed.slice(limit)) {
    if (c.id === keepId || c.id === reader.comic?.id) continue;
    progress.remember(c);
    await db.deleteComic(c.id);
    removed++;
  }
  return removed;
}

// ---------- helpers ----------
function show(name) {
  for (const v of views) $('view-' + v).hidden = v !== name;
}

let toastTimer;
function toast(msg, ms = 2500) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

function formatSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
  if (bytes < 1024 ** 3) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  return (bytes / 1024 ** 3).toFixed(2) + ' GB';
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) node.setAttribute(k, v);
  }
  for (const c of children) if (c !== null && c !== undefined) node.append(c);
  return node;
}

const coverUrls = [];
function coverUrl(comic) {
  if (!comic.cover) return '';
  const u = URL.createObjectURL(comic.cover);
  coverUrls.push(u);
  return u;
}

const overlay = {
  controller: null,
  open(title) {
    $('overlay-title').textContent = title;
    $('overlay-msg').textContent = '';
    $('overlay-bar').style.width = '0%';
    $('overlay').hidden = false;
    this.controller = new AbortController();
    return this.controller.signal;
  },
  update(msg, fraction) {
    $('overlay-msg').textContent = msg;
    if (fraction !== undefined) $('overlay-bar').style.width = Math.round(fraction * 100) + '%';
  },
  close() {
    $('overlay').hidden = true;
    this.controller = null;
  },
};
$('overlay-cancel').addEventListener('click', () => overlay.controller?.abort());

// ---------- routing ----------
function go(route) {
  if (location.hash === route) render();
  else location.hash = route;
}

document.addEventListener('click', (e) => {
  const target = e.target.closest('[data-go]');
  if (target) go(target.dataset.go);
});

window.addEventListener('hashchange', render);

function checkRedirect() {
  const redirect = drive.handleRedirect();
  if (redirect?.error) {
    setTimeout(() => toast(redirect.error === 'access_denied' ? 'Google sign-in was cancelled' : 'Sign-in failed: ' + redirect.error, 4000), 300);
  }
}

async function render() {
  checkRedirect();
  const hash = location.hash || '#/library';
  const [, view, ...rest] = hash.split('/');
  const arg = rest.map(decodeURIComponent).join('/');
  if (view !== 'read' && reader.comic) reader.close();

  if (view === 'drive') return renderDrive(arg || null);
  if (view === 'settings') return renderSettings();
  if (view === 'read') return openComic(arg);
  return renderLibrary();
}

// ---------- library ----------
let editing = false;
$('btn-edit').addEventListener('click', () => {
  editing = !editing;
  renderLibrary();
});

function progressBar(comic) {
  const pct = comic.pageCount ? ((comic.page + 1) / comic.pageCount) * 100 : 0;
  return el('div', { class: 'progress-line' }, Object.assign(document.createElement('div'), {
    style: `width:${comic.lastReadAt ? pct : 0}%`,
  }));
}

// ----- Library folder: the Drive folder whose comics fill the Library -----
const libFolder = {
  get() {
    try { return JSON.parse(localStorage.getItem('panels.libraryFolder') || 'null'); } catch { return null; }
  },
  set(folder) {
    localStorage.setItem('panels.libraryFolder', JSON.stringify(folder));
    localStorage.removeItem('panels.libraryCache');
  },
  // Last known list of the folder's comics, so the Library works offline and when signed out.
  cache() {
    try {
      const c = JSON.parse(localStorage.getItem('panels.libraryCache') || 'null');
      return c && c.folderId === this.get()?.id ? c : null;
    } catch { return null; }
  },
  saveCache(items) {
    localStorage.setItem('panels.libraryCache', JSON.stringify({ folderId: this.get()?.id, items, at: Date.now() }));
  },
};

let libRefreshing = false;
let libRefreshFailed = '';

// Find the folder automatically from a comic already opened from Drive.
async function guessLibraryFolder() {
  const comics = (await db.allComics()).filter((c) => c.driveId);
  const known = [
    ...comics.map((c) => ({ id: c.driveId, t: c.lastReadAt || c.addedAt })),
    ...Object.entries(progress.all()).map(([id, p]) => ({ id, t: p.lastReadAt || 0 })),
  ].sort((a, b) => b.t - a.t);
  if (!known.length) return null;
  const folder = await drive.parentFolder(known[0].id);
  if (folder) libFolder.set(folder);
  return folder;
}

// Fetch the folder's comic list from Drive, then redraw the Library if it changed.
async function refreshLibrary(force = false) {
  if (libRefreshing || !drive.isSignedIn() || !navigator.onLine) return;
  const cached = libFolder.cache();
  if (!force && cached && Date.now() - cached.at < 60_000) return;
  libRefreshing = true;
  try {
    let folder = libFolder.get();
    if (!folder) folder = await guessLibraryFolder();
    if (!folder) return;
    const items = await drive.listComicsDeep(folder.id);
    const changed = JSON.stringify(items) !== JSON.stringify(libFolder.cache()?.items);
    libFolder.saveCache(items);
    libRefreshFailed = '';
    if (changed && !$('view-library').hidden) renderLibrary();
  } catch (err) {
    libRefreshFailed = err instanceof drive.AuthError ? 'auth' : 'error';
    if (!$('view-library').hidden) renderLibrary();
  } finally {
    libRefreshing = false;
  }
}

function hueFor(text) {
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

function placeholderStyle(name) {
  const h = hueFor(name);
  return `background:linear-gradient(160deg,hsl(${h} 45% 32%),hsl(${(h + 40) % 360} 50% 16%))`;
}

const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const displayName = (fileName) => fileName.replace(/\.(cbr|cbz|rar|zip)$/i, '').replace(/_+/g, ' ').trim();

// Open a comic that is in the Library folder but not on the phone.
async function openRemote(item) {
  if (!navigator.onLine) { toast("You're offline, and this comic isn't saved on your phone.", 3500); return; }
  if (!drive.isSignedIn()) {
    if (confirm('Sign in to Google to open this comic?')) drive.signIn('#/library');
    return;
  }
  try {
    await openDriveComic(item, { rethrowAuth: true });
  } catch (err) {
    if (err instanceof drive.AuthError && confirm('Your Google sign-in has ended. Sign in again?')) drive.signIn('#/library');
  }
}

async function renderLibrary() {
  show('library');
  coverUrls.splice(0).forEach((u) => URL.revokeObjectURL(u));
  const comics = await db.allComics();
  const folder = libFolder.get();
  const remote = libFolder.cache()?.items || [];
  const byDrive = new Map(comics.filter((c) => c.driveId).map((c) => [c.driveId, c]));
  const read = progress.all();

  // Build entries: one per comic in the folder, plus phone comics from elsewhere.
  const entries = remote.map((item) => {
    const local = byDrive.get(item.id);
    if (local) return { local, group: item.group };
    const p = read[item.id];
    return {
      remote: item, group: item.group, name: p?.name || displayName(item.name),
      page: p?.page || 0, pageCount: p?.pageCount || 0, lastReadAt: p?.lastReadAt || 0,
    };
  });
  const inFolder = new Set(remote.map((i) => i.id));
  const others = comics.filter((c) => !c.driveId || !inFolder.has(c.driveId));
  const otherGroup = remote.length ? 'Other comics on this phone' : '';
  others.sort((a, b) => (b.lastReadAt || b.addedAt) - (a.lastReadAt || a.addedAt));
  entries.push(...others.map((local) => ({ local, group: otherGroup })));
  for (const e of entries) if (e.local) Object.assign(e, { name: e.local.name, page: e.local.page, pageCount: e.local.pageCount, lastReadAt: e.local.lastReadAt });

  const anyLocal = comics.length > 0;
  if (!anyLocal) editing = false;
  $('btn-edit').textContent = editing ? 'Done' : 'Edit';
  $('btn-edit').hidden = !anyLocal;
  $('library-grid').classList.toggle('editing', editing);

  // Continue reading: the most recent comic that has been started and not finished.
  const current = entries
    .filter((e) => e.lastReadAt && (!e.pageCount || e.page < e.pageCount - 1))
    .sort((a, b) => b.lastReadAt - a.lastReadAt)[0];
  const cont = $('continue');
  cont.textContent = '';
  if (current && !editing) {
    const open = () => (current.local ? go('#/read/' + encodeURIComponent(current.local.id)) : openRemote(current.remote));
    cont.append(el('button', { class: 'continue btn-reset', style: 'width:100%;color:inherit;text-align:left', onclick: open },
      current.local
        ? el('img', { src: coverUrl(current.local), alt: '' })
        : el('div', { class: 'ph-cover', style: placeholderStyle(current.name) }, '☁'),
      el('div', { class: 'info' },
        el('div', { class: 'label' }, 'Continue reading'),
        el('div', { class: 'name' }, current.name),
        el('div', { class: 'muted small' }, current.pageCount ? `Page ${current.page + 1} of ${current.pageCount}` : `Page ${current.page + 1}`),
        progressBar(current))));
  }

  // Heading and status line.
  $('library-title').textContent = folder ? folder.name : 'Library';
  $('btn-lib-folder').hidden = !folder;
  const note = $('library-note');
  note.textContent = '';
  if (folder && libRefreshFailed === 'auth') {
    note.append('Sign in to see new comics in this folder. ', el('button', { class: 'link-btn', onclick: () => drive.signIn('#/library') }, 'Sign in'));
  } else if (folder && !remote.length && !drive.isSignedIn()) {
    note.append('Sign in to Google to list the comics in this folder. ', el('button', { class: 'link-btn', onclick: () => drive.signIn('#/library') }, 'Sign in'));
  } else if (folder && !remote.length && libRefreshing) {
    note.textContent = 'Loading your comics…';
  }
  note.hidden = !note.textContent;

  // Group by subfolder: the folder itself first, then subfolders in name order.
  const groups = new Map();
  for (const e of entries) {
    if (!groups.has(e.group)) groups.set(e.group, []);
    groups.get(e.group).push(e);
  }
  const groupNames = [...groups.keys()].sort((a, b) => {
    if (a === b) return 0;
    if (a === '') return -1;
    if (b === '') return 1;
    if (a === otherGroup) return 1;
    if (b === otherGroup) return -1;
    return nameCollator.compare(a, b);
  });

  const grid = $('library-grid');
  grid.textContent = '';
  $('library-empty').hidden = entries.length > 0 || !!folder;
  $('library-head').hidden = !entries.length && !folder;

  for (const g of groupNames) {
    const list = groups.get(g);
    if (g !== otherGroup) list.sort((a, b) => nameCollator.compare(a.name, b.name));
    if (g) grid.append(el('h3', { class: 'group-title', style: 'grid-column:1/-1' }, g));
    for (const e of list) grid.append(e.local ? localCard(e.local) : remoteCard(e));
  }

  refreshLibrary();
}

function localCard(c) {
  const finished = c.lastReadAt && c.page >= c.pageCount - 1;
  const card = el('div', { class: 'card', role: 'button', tabindex: '0' },
    el('div', { class: 'cover' },
      el('img', { src: coverUrl(c), alt: '', loading: 'lazy' }),
      !c.lastReadAt ? el('span', { class: 'badge' }, 'New') : finished ? el('span', { class: 'badge' }, 'Read') : null,
      c.streamed ? el('span', { class: 'badge streamed' }, 'Streamed') : null,
      progressBar(c)),
    el('div', { class: 'name' }, c.name),
    el('button', {
      class: 'delete', 'aria-label': 'Remove ' + c.name,
      onclick: async (e) => {
        e.stopPropagation();
        if (!confirm(`Remove "${c.name}" from this phone? It stays in your Google Drive.`)) return;
        progress.remember(c);
        await db.deleteComic(c.id);
        renderLibrary();
      },
    }, '×'));
  card.addEventListener('click', () => { if (!editing) go('#/read/' + encodeURIComponent(c.id)); });
  return card;
}

// A comic in the Library folder that isn't on the phone: tap to download it.
function remoteCard(e) {
  const finished = e.lastReadAt && e.pageCount && e.page >= e.pageCount - 1;
  const card = el('div', { class: 'card remote', role: 'button', tabindex: '0' },
    el('div', { class: 'cover' },
      el('div', { class: 'ph', style: placeholderStyle(e.name) }, e.name),
      el('span', { class: 'badge cloud', title: 'In Google Drive, not on this phone' }, '☁'),
      finished ? el('span', { class: 'badge' }, 'Read') : null,
      progressBar(e)),
    el('div', { class: 'name' }, e.name));
  card.addEventListener('click', () => { if (!editing) openRemote(e.remote); });
  return card;
}

// Import from the Files app (works without Google too).
$('file-input').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  let lastId = null;
  for (const f of files) {
    const id = 'local:' + f.name + ':' + f.size;
    const signal = overlay.open(f.name);
    try {
      const { importComic } = await importer();
      await importComic(f, { id, name: f.name, source: 'files' }, (m, p) => {
        if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
        overlay.update(m, p);
      });
      lastId = id;
    } catch (err) {
      if (err.name !== 'AbortError') alert(`Couldn't open ${f.name}: ${err.message}`);
      await db.deleteComic(id);
    } finally {
      overlay.close();
    }
  }
  if (files.length === 1 && lastId) go('#/read/' + encodeURIComponent(lastId));
  else renderLibrary();
});

// ---------- Google Drive ----------
const ROOTS = [
  { id: 'root', name: 'My Drive' },
  { id: 'shared', name: 'Shared with me' },
];
let crumbs = JSON.parse(localStorage.getItem('panels.crumbs') || 'null') || [];
let currentItems = [];

function saveCrumbs() {
  localStorage.setItem('panels.crumbs', JSON.stringify(crumbs));
}

function renderCrumbs() {
  const nav = $('drive-crumbs');
  nav.textContent = '';
  nav.hidden = !crumbs.length;
  nav.append(el('button', { onclick: () => go('#/drive') }, 'Drive'));
  crumbs.forEach((c, i) => {
    nav.append(el('span', {}, '›'));
    if (i === crumbs.length - 1) nav.append(el('span', { class: 'current' }, c.name));
    else nav.append(el('button', { onclick: () => go('#/drive/' + encodeURIComponent(c.id)) }, c.name));
  });
  requestAnimationFrame(() => { nav.scrollLeft = nav.scrollWidth; });
}

function showSignin(msg) {
  $('drive-signin').hidden = false;
  $('drive-signin-msg').textContent = msg;
  $('drive-list').textContent = '';
  $('drive-empty').hidden = true;
  $('btn-drive-all').hidden = true;
}

// "Use as Library" bar for the folder being browsed.
function renderLibBar() {
  const here = crumbs[crumbs.length - 1];
  const bar = $('drive-libbar');
  bar.hidden = !here || ROOTS.some((r) => r.id === here.id);
  if (bar.hidden) return;
  const isLib = libFolder.get()?.id === here.id;
  $('drive-libbar-text').textContent = isLib ? 'This folder is your Library' : 'Show this folder in your Library?';
  $('btn-set-library').hidden = isLib;
}

$('btn-set-library').addEventListener('click', () => {
  const here = crumbs[crumbs.length - 1];
  if (!here) return;
  libFolder.set({ id: here.id, name: here.name });
  renderLibBar();
  toast(`Your Library now shows every comic in "${here.name}"`, 3500);
});

$('btn-signin').addEventListener('click', () => {
  if (!drive.getClientId()) { go('#/settings'); toast('Add your Google Client ID first'); return; }
  drive.signIn(location.hash || '#/drive');
});

async function renderDrive(folderId) {
  show('drive');
  $('drive-signin').hidden = true;
  $('drive-empty').hidden = true;
  const list = $('drive-list');

  // Keep the breadcrumb trail in step with the folder being shown.
  if (!folderId) crumbs = [];
  else {
    const at = crumbs.findIndex((c) => c.id === folderId);
    if (at >= 0) crumbs = crumbs.slice(0, at + 1);
    else {
      const root = ROOTS.find((r) => r.id === folderId);
      crumbs = [root || { id: folderId, name: libFolder.get()?.id === folderId ? libFolder.get().name : 'Folder' }];
    }
  }
  saveCrumbs();
  $('drive-title').textContent = crumbs.length ? crumbs[crumbs.length - 1].name : 'Google Drive';
  renderCrumbs();
  renderLibBar();

  if (!drive.getClientId()) {
    showSignin('To browse Google Drive, first add your Google Client ID in Settings.');
    $('btn-signin').textContent = 'Open Settings';
    return;
  }
  $('btn-signin').textContent = 'Sign in with Google';
  if (!drive.isSignedIn()) {
    showSignin(navigator.onLine ? 'Sign in with Google to browse your comics.' : "You're offline. Your downloaded comics are in the Library.");
    return;
  }

  if (!folderId) {
    list.textContent = '';
    $('btn-drive-all').hidden = true;
    for (const r of ROOTS) list.append(folderRow(r));
    return;
  }

  list.textContent = '';
  list.append(el('li', {}, el('span', { class: 'muted' }, 'Loading…')));
  try {
    const [items, comics] = await Promise.all([drive.listFolder(folderId), db.allComics()]);
    if (crumbs[crumbs.length - 1]?.id !== folderId) return; // user navigated away
    const onPhone = new Map(comics.filter((c) => c.driveId).map((c) => [c.driveId, c]));
    currentItems = items;
    list.textContent = '';
    for (const item of items) {
      list.append(item.isFolder ? folderRow(item) : comicRow(item, onPhone.get(item.id)));
    }
    $('drive-empty').hidden = items.length > 0;
    const notSaved = items.filter((i) => !i.isFolder && (!onPhone.has(i.id) || onPhone.get(i.id).streamed));
    $('btn-drive-all').hidden = notSaved.length < 2;
  } catch (err) {
    handleDriveError(err);
  }
}

function handleDriveError(err) {
  if (err instanceof drive.AuthError) {
    showSignin('Your Google session ended. Sign in again to continue.');
  } else if (!navigator.onLine) {
    showSignin("You're offline. Your downloaded comics are in the Library.");
    $('btn-signin').hidden = true;
  } else {
    $('drive-list').textContent = '';
    toast('Drive error: ' + err.message, 4000);
  }
}

const FOLDER_ICON = '<svg viewBox="0 0 24 24"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2Z"/></svg>';
const BOOK_ICON = '<svg viewBox="0 0 24 24"><path d="M18 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2Zm0 18H6V4h2v8l2.5-1.5L13 12V4h5v16Z"/></svg>';

function folderRow(item) {
  const ico = el('div', { class: 'ico folder' });
  ico.innerHTML = FOLDER_ICON;
  return el('li', {
    onclick: () => {
      if (!crumbs.some((c) => c.id === item.id)) crumbs.push({ id: item.id, name: item.name });
      saveCrumbs();
      go('#/drive/' + encodeURIComponent(item.id));
    },
  }, ico, el('div', { class: 'main' }, el('div', { class: 'title' }, item.name)), el('span', { class: 'state' }, '›'));
}

function comicRow(item, local) {
  const ico = el('div', { class: 'ico comic' });
  ico.innerHTML = BOOK_ICON;
  const read = progress.get(item.id);
  const state = !local ? (read ? `p. ${read.page + 1}` : '') : local.streamed ? 'Streamed' : '✓ Saved';
  return el('li', { onclick: () => openDriveComic(item) },
    ico,
    el('div', { class: 'main' },
      el('div', { class: 'title' }, item.name.replace(/\.(cbr|cbz|rar|zip)$/i, '')),
      el('div', { class: 'sub' }, [item.name.split('.').pop().toUpperCase(), formatSize(item.size)].filter(Boolean).join(' · '))),
    el('span', { class: 'state' + (local && !local.streamed ? ' saved' : '') }, state));
}

// keep: true stores the comic for good; false streams it (removed later by trimStreamed).
async function downloadAndImport(item, label, keep = settings.keep === 'all') {
  const id = 'drive:' + item.id;
  const signal = overlay.open(label || item.name);
  try {
    overlay.update('Connecting…', 0);
    const blob = await drive.download(item.id, item.size, (loaded, total) => {
      overlay.update(`Downloading… ${formatSize(loaded)}${total ? ' of ' + formatSize(total) : ''}`, total ? (loaded / total) * 0.6 : 0);
    }, signal);
    const { importComic } = await importer();
    await importComic(blob, { id, name: item.name, source: 'drive', driveId: item.id }, (m, p) => {
      if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      overlay.update(m, 0.6 + p * 0.4);
    });
    // Pick up where this comic was left last time, if it was streamed before.
    const read = progress.get(item.id);
    await db.updateComic(id, { streamed: !keep, ...(read && { page: read.page, mode: read.mode, fit: read.fit, lastReadAt: read.lastReadAt }) });
    return id;
  } catch (err) {
    await db.deleteComic(id).catch(() => {});
    throw err;
  } finally {
    overlay.close();
  }
}

async function openDriveComic(item, { rethrowAuth = false } = {}) {
  // The first comic opened from a Drive folder makes that folder the Library.
  const here = crumbs[crumbs.length - 1];
  if (!libFolder.get() && !$('view-drive').hidden && here && !ROOTS.some((r) => r.id === here.id)) {
    libFolder.set({ id: here.id, name: here.name });
    toast(`Your Library now shows every comic in "${here.name}"`, 3500);
  }
  const existing = await db.getComic('drive:' + item.id);
  if (existing) { go('#/read/' + encodeURIComponent(existing.id)); return; }
  try {
    const id = await downloadAndImport(item, settings.keep === 'all' ? item.name : 'Streaming ' + item.name);
    await trimStreamed(id);
    go('#/read/' + encodeURIComponent(id));
  } catch (err) {
    if (err.name === 'AbortError') return;
    if (err instanceof drive.AuthError && rethrowAuth) throw err;
    if (err instanceof drive.AuthError) handleDriveError(err);
    else alert(`Couldn't open ${item.name}: ${err.message}`);
  }
}

$('btn-drive-all').addEventListener('click', async () => {
  const comics = await db.allComics();
  const saved = new Set(comics.filter((c) => !c.streamed).map((c) => c.driveId));
  // Streamed comics already on the phone just become kept: no new download.
  for (const c of comics) {
    if (c.streamed && currentItems.some((i) => i.id === c.driveId)) await db.updateComic(c.id, { streamed: false });
  }
  const onPhone = new Set(comics.map((c) => c.driveId));
  const todo = currentItems.filter((i) => !i.isFolder && !saved.has(i.id) && !onPhone.has(i.id));
  if (!todo.length) { toast('Every comic in this folder is saved'); render(); return; }
  const total = todo.reduce((s, i) => s + i.size, 0);
  if (!confirm(`Download ${todo.length} comics (${formatSize(total)}) to this phone?`)) return;
  let ok = 0;
  for (let n = 0; n < todo.length; n++) {
    try {
      await downloadAndImport(todo[n], `${n + 1} of ${todo.length}: ${todo[n].name}`, true);
      ok++;
    } catch (err) {
      if (err.name === 'AbortError') break;
      if (err instanceof drive.AuthError) { handleDriveError(err); return; }
      toast(`Skipped ${todo[n].name}: ${err.message}`, 4000);
    }
  }
  toast(`Saved ${ok} comic${ok === 1 ? '' : 's'}`);
  render();
});

// ---------- settings ----------
async function renderSettings() {
  show('settings');
  $('client-id').value = drive.getClientId();
  $('origin-value').textContent = location.origin;
  $('redirect-value').textContent = drive.redirectUri();
  $('account-status').textContent = drive.isSignedIn()
    ? 'Signed in' + (drive.accountEmail() ? ' as ' + drive.accountEmail() : '')
    : drive.accountEmail() ? `Session ended for ${drive.accountEmail()}. You'll sign in again when you open Drive.` : 'Not signed in.';
  $('btn-signout').hidden = !drive.isSignedIn() && !drive.accountEmail();
  $('default-mode').value = settings.mode;
  $('default-fit').value = settings.fit;
  $('keep-mode').value = settings.keep;
  $('version').textContent = 'Panels ' + VERSION;

  const comics = await db.allComics();
  const streamedCount = comics.filter((c) => c.streamed).length;
  let text = `${comics.length - streamedCount} comic${comics.length - streamedCount === 1 ? '' : 's'} saved`
    + (streamedCount ? `, ${streamedCount} streamed.` : '.');
  if (navigator.storage?.estimate) {
    const { usage, quota } = await navigator.storage.estimate();
    text += ` Using ${formatSize(usage)}` + (quota ? ` of about ${formatSize(quota)} available.` : '.');
  }
  if (navigator.storage?.persisted && await navigator.storage.persisted()) text += ' Storage is protected from automatic clean-up.';
  $('storage-status').textContent = text;
}

$('btn-save-client').addEventListener('click', () => {
  const v = $('client-id').value.trim();
  if (v && !/\.apps\.googleusercontent\.com$/.test(v)) {
    toast('That doesn\'t look like a Client ID. It ends in .apps.googleusercontent.com', 4000);
    return;
  }
  drive.setClientId(v);
  toast('Saved');
});
$('btn-signout').addEventListener('click', () => { drive.signOut(); renderSettings(); toast('Signed out'); });
$('default-mode').addEventListener('change', (e) => { settings.mode = e.target.value; });
$('default-fit').addEventListener('change', (e) => { settings.fit = e.target.value; });
$('keep-mode').addEventListener('change', async (e) => {
  settings.keep = e.target.value;
  const removed = await trimStreamed();
  if (removed) toast(`Removed ${removed} streamed comic${removed === 1 ? '' : 's'}`);
  renderSettings();
});
$('btn-clear').addEventListener('click', async () => {
  if (!confirm('Remove every downloaded comic from this phone? Your Google Drive files are not touched.')) return;
  (await db.allComics()).forEach((c) => progress.remember(c));
  await db.clearAll();
  renderSettings();
  toast('All comics removed');
});
document.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($(b.dataset.copy).textContent);
    toast('Copied');
  } catch { toast('Copy failed. Press and hold the text to copy it.'); }
}));

// ---------- reader ----------
const reader = new Reader({ onClose: () => { if (location.hash.startsWith('#/read')) go('#/library'); } });
reader.toast = toast;

async function openComic(id) {
  const comic = await db.getComic(id);
  if (!comic) { go('#/library'); return; }
  show('reader');
  if (reader.comic?.id === id) return;
  if (reader.comic) reader.close();
  reader.open(comic, { mode: settings.mode, fit: settings.fit });
}

// Save progress when the app goes to the background.
document.addEventListener('visibilitychange', () => { if (document.hidden) reader.flushSave(); });

// ---------- startup ----------
render();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
// Ask the browser to keep downloaded comics (iOS grants this for home-screen apps).
navigator.storage?.persist?.().catch(() => {});
