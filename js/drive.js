// Google Drive access with the OAuth 2.0 implicit (redirect) flow.
// Redirects work reliably in an iPhone home-screen app, where pop-ups do not.

const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const API = 'https://www.googleapis.com/drive/v3';
const LS = {
  clientId: 'panels.clientId',
  token: 'panels.token',
  state: 'panels.oauthState',
  email: 'panels.email',
};

export class AuthError extends Error {}

export function redirectUri() {
  return location.origin + location.pathname.replace(/index\.html$/, '');
}

// Built-in Client ID for this site. Settings can override it.
const DEFAULT_CLIENT_ID = '910551170495-dhhbm4f87mbis5ffji0sde1sapol0s7q.apps.googleusercontent.com';

export function getClientId() {
  return (localStorage.getItem(LS.clientId) || '').trim() || DEFAULT_CLIENT_ID;
}

export function setClientId(id) {
  localStorage.setItem(LS.clientId, id.trim());
}

function readToken() {
  try {
    const t = JSON.parse(localStorage.getItem(LS.token) || 'null');
    if (t && t.expiresAt > Date.now() + 60_000) return t.accessToken;
  } catch { /* ignore */ }
  return null;
}

export function isSignedIn() {
  return !!readToken();
}

export function accountEmail() {
  return localStorage.getItem(LS.email) || '';
}

export function signIn(returnRoute) {
  const clientId = getClientId();
  if (!clientId) throw new Error('Add your Google Client ID in Settings first.');
  const state = crypto.getRandomValues(new Uint32Array(4)).join('-');
  localStorage.setItem(LS.state, JSON.stringify({ state, returnRoute }));
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri(),
    response_type: 'token',
    scope: SCOPE + ' email',
    include_granted_scopes: 'true',
    state,
  });
  const email = accountEmail();
  if (email) params.set('login_hint', email);
  location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + params;
}

// Call on startup. Returns the route to go back to after sign-in, or null.
export function handleRedirect() {
  const hash = location.hash.slice(1);
  if (!/(^|&)(access_token|error)=/.test(hash)) return null;
  const p = new URLSearchParams(hash);
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(LS.state) || '{}'); } catch { /* ignore */ }
  localStorage.removeItem(LS.state);
  const route = saved.returnRoute || '#/drive';
  history.replaceState(null, '', location.pathname + route);
  if (p.get('error')) return { route, error: p.get('error') };
  if (!saved.state || p.get('state') !== saved.state) return { route, error: 'state_mismatch' };
  localStorage.setItem(LS.token, JSON.stringify({
    accessToken: p.get('access_token'),
    expiresAt: Date.now() + Number(p.get('expires_in') || 3600) * 1000,
  }));
  fetchEmail();
  return { route };
}

async function fetchEmail() {
  try {
    const res = await authFetch('https://www.googleapis.com/oauth2/v3/userinfo');
    const info = await res.json();
    if (info.email) localStorage.setItem(LS.email, info.email);
  } catch { /* not important */ }
}

export function signOut() {
  const token = readToken();
  localStorage.removeItem(LS.token);
  localStorage.removeItem(LS.email);
  if (token) {
    fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(token), { method: 'POST' }).catch(() => {});
  }
}

async function authFetch(url, opts = {}) {
  const token = readToken();
  if (!token) throw new AuthError('Not signed in');
  const res = await fetch(url, {
    ...opts,
    headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + token },
  });
  if (res.status === 401) {
    localStorage.removeItem(LS.token);
    throw new AuthError('Session expired');
  }
  if (!res.ok) {
    let msg = res.status + ' ' + res.statusText;
    try { msg = (await res.json()).error.message || msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  return res;
}

const COMIC_RE = /\.(cbr|cbz|rar|zip)$/i;
const FOLDER = 'application/vnd.google-apps.folder';
const SHORTCUT = 'application/vnd.google-apps.shortcut';

// folderId: a Drive folder id, 'root' for My Drive, or 'shared' for "Shared with me".
export async function listFolder(folderId) {
  const q = folderId === 'shared'
    ? 'sharedWithMe = true and trashed = false'
    : `'${folderId.replace(/'/g, "\\'")}' in parents and trashed = false`;
  const items = [];
  let pageToken = '';
  do {
    const params = new URLSearchParams({
      q,
      fields: 'nextPageToken, files(id, name, mimeType, size, modifiedTime, shortcutDetails)',
      pageSize: '1000',
      orderBy: 'folder,name_natural',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const res = await authFetch(`${API}/files?${params}`);
    const data = await res.json();
    items.push(...data.files);
    pageToken = data.nextPageToken;
  } while (pageToken);

  return items
    .map((f) => {
      if (f.mimeType === SHORTCUT && f.shortcutDetails) {
        return { ...f, id: f.shortcutDetails.targetId, mimeType: f.shortcutDetails.targetMimeType };
      }
      return f;
    })
    .filter((f) => f.mimeType === FOLDER || COMIC_RE.test(f.name))
    .map((f) => ({
      id: f.id,
      name: f.name,
      isFolder: f.mimeType === FOLDER,
      size: Number(f.size || 0),
    }));
}

export async function getMeta(fileId) {
  const params = new URLSearchParams({ fields: 'id, name, size', supportsAllDrives: 'true' });
  const res = await authFetch(`${API}/files/${encodeURIComponent(fileId)}?${params}`);
  return res.json();
}

export async function download(fileId, expectedSize, onProgress, signal) {
  const res = await authFetch(`${API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, { signal });
  const total = expectedSize || Number(res.headers.get('Content-Length')) || 0;
  if (!res.body || !res.body.getReader) return res.blob();
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress?.(loaded, total);
  }
  return new Blob(chunks);
}

// Every comic in a folder and its subfolders (up to maxDepth levels down).
// Each comic gets `group`: the subfolder path it sits in ('' for the folder itself).
export async function listComicsDeep(folderId, maxDepth = 2, maxFolders = 80) {
  const comics = [];
  const queue = [{ id: folderId, group: '', depth: 0 }];
  let folders = 0;
  while (queue.length && folders < maxFolders) {
    const { id, group, depth } = queue.shift();
    folders++;
    const items = await listFolder(id);
    for (const item of items) {
      if (item.isFolder) {
        if (depth < maxDepth) queue.push({ id: item.id, group: group ? `${group} › ${item.name}` : item.name, depth: depth + 1 });
      } else {
        comics.push({ id: item.id, name: item.name, size: item.size, group });
      }
    }
  }
  return comics;
}

// The folder a file sits in, as { id, name }, or null.
export async function parentFolder(fileId) {
  const params = new URLSearchParams({ fields: 'parents', supportsAllDrives: 'true' });
  const res = await authFetch(`${API}/files/${encodeURIComponent(fileId)}?${params}`);
  const parentId = (await res.json()).parents?.[0];
  if (!parentId) return null;
  const meta = await getMeta(parentId);
  return { id: parentId, name: meta.name };
}
