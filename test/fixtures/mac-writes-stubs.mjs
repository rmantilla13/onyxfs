// Stand-in for lib/db.js, for test/mac-writes-api.test.js: the routes Onyx
// for Mac writes through run for real — requirePrincipal and the desktop
// guard, getPrincipal and can(), lib/storage.js, lib/preview-gc.js,
// lib/replace-content.js — and only the database is replaced, by an
// in-memory store in globalThis.__mw that the test arranges. (The bucket is
// replaced one level further down, at the S3 client's send(); see the test.)
// test/playback-links.test.js runs the listing and the download routes
// against the same store.
//
// The access answers are computed, not configured: canModifyFile is the real
// fileWriteDecision over the real driveAccess, getFilespaceForWrite the real
// canWriteDrive, canModifyFolder the real folderRoleAllows — imported from
// the modules that define them — so a refusal here is the rule refusing.
// The UPDATEs keep their WHERE clauses (replaceFileContent's above all).
//
// Folder rows are keyed as the table's unique index keys them: a name within
// a scope (the drive's prefix, '' for the library). `globalNames` stands for
// the old primary key on the name alone, while it is still there. The SQL
// itself is test/replace-content-db.test.js's and test/folder-scope-db.test.js's,
// against a real database.

import { fileWriteDecision, folderRoleAllows, strongestFolderRole } from '../../lib/db.js';
import { driveAccess, canWriteDrive, DRIVE_WRITE_ROLES } from '../../lib/drive-access.js';
import { randomUUID } from 'node:crypto';
import { MEDIA_KEYS } from '../../lib/media.js';
import { fileInLink, RESERVED_SEGMENT_RE } from '../../lib/folder-links.js';
import { THUMB_ARTIFACT_RE, SYSTEM_KEY_RE } from '../../lib/file-query.js';

export const UPLOAD_KEY_TTL_MS = 24 * 60 * 60 * 1000;
const s = () => globalThis.__mw;
const now = () => s().now ?? Date.now();
const copy = (v) => (v == null ? null : structuredClone(v));
const norm = (e) => String(e || '').trim().toLowerCase();
const clean = (p) => String(p || '').replace(/^\/+|\/+$/g, '');
const nextSeq = () => ++s().seq;
const live = () => [...s().files.values()].filter((f) => !f.deletedAt);
const under = (folder, a) => folder === a || String(folder || '').startsWith(`${a}/`);

// ── settings, people, tokens ──
export async function getSetting(key) { return copy(s().settings.get(key) ?? null); }
export async function setSetting(key, value) { s().settings.set(key, copy(value)); }
export async function getPersonByEmail(email) { return copy(s().people.get(norm(email)) || null); }
export async function upsertPerson(email) { return getPersonByEmail(email); }
export async function touchPersonSeen() {}
export async function sessionRowFor(email) {
  const e = norm(email);
  return { person: copy(s().people.get(e) || null), inviteStatus: s().invites.has(e) ? 'approved' : null, avatar: null, deviceOk: true };
}
export async function isEmailApprovedInvite(email) {
  const e = norm(email);
  return s().invites.has(e) && s().people.get(e)?.status !== 'suspended';
}
export async function getDesktopTokenByRaw(raw) {
  const t = s().tokens.get(raw);
  if (!t || (t.expiresAt != null && t.expiresAt < now())) return null;
  return { id: t.id, email: t.email, label: null, createdAt: 0, expiresAt: t.expiresAt ?? null };
}
export async function touchDesktopToken() {}
export async function insertAuditEvent(e) { s().audit.push(e); return { id: String(s().audit.length), at: now() }; }
// A share link's row as stored (snake_case, as lib/db.js getShareRow returns
// it), for lib/share-access.js to decide from as it does from the real one.
export async function getShareRow(token) { return copy(s().shares?.get(token) || null); }
export async function isLinkCreatorPaused(email) {
  const p = s().people.get(norm(email));
  return p?.status === 'suspended' && p.pauseLinks !== false;
}
export async function getFileMetadataSchema() { return null; }

// ── drives and access ──
function drive(id) { return s().drives.find((d) => d.id === id) || null; }
export async function loadDriveGrants(email) {
  const e = norm(email);
  const roles = {};
  for (const [k, role] of s().grants) {
    const [id, who] = k.split('|');
    if (who === e) roles[id] = role;
  }
  return {
    drives: s().drives.map((d) => ({ id: d.id, prefix: d.prefix, shareKinds: null, quotaBytes: d.quotaBytes ?? null })),
    roles, isAdmin: false,
  };
}
export async function folderGrantsFor() { return []; }
export async function getFilespaceForUser(email, id, principal) {
  const role = principal?.isAdmin ? 'owner' : (principal?.driveScope?.roles?.[id] || null);
  const fs = role ? drive(id) : null;
  return fs ? { ...copy(fs), role } : null;
}
export async function getFilespaceForWrite(email, id, principal) {
  const fs = await getFilespaceForUser(email, id, principal);
  return fs && canWriteDrive(fs.role) ? fs : null;
}
const scopeOf = (p) => (p.isAdmin ? { drives: [], roles: {}, isAdmin: true } : p.driveScope);
const aclOf = (fileId, p) => s().acl.get(`${fileId}|${norm(p.email)}`) || null;

export async function canAccessFile(file, p = {}) {
  if (!file) return false;
  if (p.isAdmin) return true;
  const d = driveAccess(file.storageKey, scopeOf(p));
  if (d.inDrive && !d.read) return !!aclOf(file.id, p);
  if (norm(file.createdBy) === norm(p.email)) return true;
  if (file.visibility === 'org') return true;
  return !!aclOf(file.id, p);
}
export async function modifiableFileIds(files, p = {}, { action = 'files.edit' } = {}) {
  const out = new Set();
  for (const f of files || []) {
    if (!f) continue;
    const access = aclOf(f.id, p);
    const d = fileWriteDecision({
      file: f, principal: p, fileAccess: DRIVE_WRITE_ROLES.has(access) ? access : null,
      folderRoles: [], drive: p.isAdmin ? null : driveAccess(f.storageKey, scopeOf(p)), action,
    });
    if (d.allowed) out.add(f.id);
  }
  return out;
}
export async function canModifyFile(file, p = {}, { action = 'files.edit' } = {}) {
  if (!file) return false;
  return (await modifiableFileIds([file], p, { action })).has(file.id);
}
export async function canModifyFolder(folder, p = {}, { driveRole = null, tag = null } = {}) {
  if (p.isAdmin) return true;
  // As folderRoleFor: every path in a drive is the drive's own.
  const fromDrive = DRIVE_WRITE_ROLES.has(driveRole) && tag ? driveRole : null;
  return folderRoleAllows(strongestFolderRole([fromDrive]), 'modify');
}
// As lib/db.js: canModifyFolder for each library path. This store holds no
// folder grants, so it is every path for an admin and none for anyone else.
export async function modifiableLibraryFolders(folders = [], p = {}) {
  const paths = [...new Set((folders || []).filter((f) => typeof f === 'string' && f))];
  const mine = [];
  for (const f of paths) if (await canModifyFolder(f, p, { tag: '' })) mine.push(f);
  return new Set(mine);
}

// ── files ──
export async function getFileById(id) { return copy(s().files.get(String(id)) || null); }
export async function createFile(data = {}) {
  const id = crypto.randomUUID();
  const row = {
    id, name: (data.name || 'Untitled').trim(), folder: data.folder || '', kind: data.kind || 'other', mime: data.mime || null,
    size: data.size != null ? Number(data.size) : null, url: data.url, storage: data.storage || 'blob', storageKey: data.storageKey || null,
    tags: data.tags || [], notes: data.notes || null, visibility: data.visibility || 'org',
    thumbnailUrl: null, thumbnailKey: data.thumbnailKey || null, filmstripKey: data.filmstripKey || null,
    posterKey: data.posterKey || null, thumbSizes: data.thumbSizes || [],
    deletedAt: null, trashKey: null, deletedBy: null, version: 1, contentHash: data.contentHash || null,
    metadata: data.metadata || {}, createdBy: data.createdBy || null, createdAt: now(), updatedAt: now(), seq: nextSeq(),
    fileCreatedAt: data.fileCreatedAt ?? null, fileModifiedAt: data.fileModifiedAt ?? null,
  };
  s().files.set(id, row);
  return copy(row);
}
function touch(row) { Object.assign(row, { version: (row.version || 1) + 1, updatedAt: now(), seq: nextSeq() }); }
export async function updateFile(id, fields = {}) {
  const row = s().files.get(id);
  if (!row) return null;
  for (const k of ['name', 'folder', 'notes']) if (fields[k] != null) row[k] = fields[k];
  if (fields.tags !== undefined) row.tags = fields.tags;
  if (fields.metadata && typeof fields.metadata === 'object') row.metadata = { ...row.metadata, ...fields.metadata };
  if (fields.fileCreatedAt != null) row.fileCreatedAt = fields.fileCreatedAt;
  touch(row);
  return copy(row);
}
// A thumbnail recorded after the fact, as lib/db.js's setFileThumbnail
// records it: the siblings and the poster that came with it or none, the
// media facts merged in, and seq moved — not version, nor updatedAt.
export async function setFileThumbnail(id, thumbnailKey, media = {}, posterKey = null, thumbSizes = null, { placeholder = null } = {}) {
  const row = s().files.get(String(id));
  if (!row) return null;
  const { placeholder: _old, ...kept } = row.metadata || {};
  Object.assign(row, {
    thumbnailKey, thumbnailUrl: null, posterKey: posterKey || null, thumbSizes: thumbSizes || [],
    metadata: { ...kept, ...media, ...(placeholder ? { placeholder } : {}) }, seq: nextSeq(),
  });
  return copy(row);
}
// A thumbnail's placeholder, as setFilePlaceholder records it: for a live row
// whose thumbnail is still the one it was drawn from.
export async function setFilePlaceholder(id, placeholder, { thumbnailKey } = {}) {
  const row = s().files.get(String(id));
  if (!row || row.deletedAt) return null;
  if (row.thumbnailKey !== thumbnailKey) return 'changed';
  Object.assign(row, { metadata: { ...row.metadata, placeholder }, seq: nextSeq() });
  return copy(row);
}
// A sound's waveform, as lib/db.js's setFileWaveform records it: merged into
// the metadata with seq moved, only for a live row — and only for the
// contents it was drawn from, when it says which.
export async function setFileWaveform(id, waveform, { contentHash } = {}) {
  const row = s().files.get(String(id));
  if (!row || row.deletedAt) return null;
  if (contentHash != null && row.contentHash !== contentHash) return 'changed';
  Object.assign(row, { metadata: { ...row.metadata, waveform }, seq: nextSeq() });
  return copy(row);
}
export async function setFilePoster(id, posterKey, media = {}) {
  const row = s().files.get(String(id));
  if (!row) return null;
  row.posterKey = posterKey;
  row.metadata = { ...media, ...row.metadata };
  return copy(row);
}
// A filmstrip recorded after the fact, as lib/db.js's setFileFilmstrip
// records it: the key, its geometry as metadata.filmstrip, and seq moved —
// not version, nor updatedAt.
export async function setFileFilmstrip(id, filmstripKey, filmstrip) {
  const row = s().files.get(String(id));
  if (!row) return null;
  Object.assign(row, { filmstripKey, metadata: { ...row.metadata, filmstrip }, seq: nextSeq() });
  return copy(row);
}
// The proxy queue, as far as POST /api/files needs it: asking for one is a row
// keyed by file id, so the test can see WHETHER a heavy upload queued one. The
// lease and the atomic claim are lib/db.js's, against a real database
// (test/proxies.test.js pins their SQL).
export async function requestProxy(fileId, { requestedBy = null } = {}) {
  const row = { fileId, status: 'queued', requestedBy, requestedAt: now(), proxyKey: null, sourceKey: null };
  (s().proxies ||= new Map()).set(String(fileId), row);
  return copy(row);
}
export async function getProxy(fileId) { return copy(s().proxies?.get(String(fileId)) || null); }
export async function getProxies(ids = []) {
  const m = new Map();
  for (const id of ids) { const r = s().proxies?.get(String(id)); if (r) m.set(String(id), copy(r)); }
  return m;
}
export async function attachProxies(files = []) { return files; }
// What a listing plays (lib/file-listing.js playableProxies), by the SQL's
// rule: a finished job's key, unless the file's contents changed since. Each
// call is kept in `proxyLookups`, so a test sees which rows were asked about
// — and that a page with nothing worth a proxy asks about none.
export async function finishedProxyKeys(files = []) {
  const list = (files || []).filter((f) => f?.id);
  (s().proxyLookups ||= []).push(list.map((f) => f.id));
  const out = new Map();
  for (const f of list) {
    const r = s().proxies?.get(String(f.id));
    const stale = !!r?.sourceKey && !!f.storageKey && r.sourceKey !== f.storageKey;
    if (r?.status === 'done' && r.proxyKey && !stale) out.set(f.id, r.proxyKey);
  }
  return out;
}
export async function proxyKeysFor(ids = []) {
  const list = Array.isArray(ids) ? ids : [ids];
  return list.map((id) => s().proxies?.get(String(id))?.proxyKey).filter(Boolean);
}
export async function proxyKeysInUse(keys = []) {
  const held = new Set([...(s().proxies?.values() || [])].map((r) => r.proxyKey).filter(Boolean));
  return new Set(keys.filter((k) => held.has(k)));
}
function deleteProxyRow(id) { s().proxies?.delete(String(id)); }

function followTranscripts(id, toKey) {
  const t = s().transcripts.get(id);
  const row = s().files.get(id);
  if (t && row && t.sourceKey === row.storageKey) t.sourceKey = toKey;
}
export async function setFileStorageKey(id, storageKey) {
  const row = s().files.get(id);
  followTranscripts(id, storageKey);
  if (row) { row.storageKey = storageKey; touch(row); }
  return { ok: true };
}
// As the SQL: only a live row still at `fromKey`; no transcript follows.
export async function replaceFileContent(id, { fromKey, toKey, url, size = null, mime = null, kind = null, contentHash = null, fileModifiedAt = null } = {}) {
  const row = s().files.get(String(id));
  if (!row || row.deletedAt || row.storageKey !== fromKey) return null;
  const metadata = { ...row.metadata };
  for (const k of MEDIA_KEYS) delete metadata[k];
  Object.assign(row, {
    storageKey: toKey, url, size, mime: mime ?? row.mime, kind: kind ?? row.kind, contentHash,
    fileModifiedAt: fileModifiedAt ?? now(), // as the SQL: the one given, else now; created stays
    thumbnailKey: null, thumbnailUrl: null, posterKey: null, thumbSizes: [], filmstripKey: null, metadata,
  });
  touch(row);
  return copy(row);
}
export async function softDeleteFile(id, { trashKey = null, deletedBy = null } = {}) {
  const row = s().files.get(id);
  if (!row) return null;
  Object.assign(row, { deletedAt: now(), trashKey, deletedBy, updatedAt: now(), seq: nextSeq() });
  return copy(row);
}
// As the real two: live rows only, and each trashed with a seq of its own.
export async function getLiveFiles(ids = []) { return ids.map((id) => s().files.get(id)).filter((f) => f && !f.deletedAt).map(copy); }
export async function softDeleteFiles(ids = [], { deletedBy = null } = {}) {
  const live = (await getLiveFiles(ids)).map((f) => f.id);
  for (const id of live) await softDeleteFile(id, { deletedBy });
  return live;
}
// lib/trash-move.js's three, with the real queries' WHERE clauses.
export async function setTrashKeyIfUnmoved(id, { trashKey, storageKey } = {}) {
  const row = s().files.get(id);
  if (!row || !row.deletedAt || row.trashKey || row.storageKey !== storageKey) return false;
  row.trashKey = trashKey;
  return true;
}
export async function trashedRowAtKey(key) {
  const rows = [...s().files.values()];
  if (rows.some((f) => f.storageKey === key && !f.deletedAt)) return null;
  const hit = rows.filter((f) => f.storageKey === key && f.deletedAt && !f.trashKey)
    .sort((a, b) => b.deletedAt - a.deletedAt)[0];
  return copy(hit || null);
}
export async function listUnmovedTrash({ limit = 200, maxBytes } = {}) {
  const rows = [...s().files.values()];
  return rows
    .filter((f) => f.deletedAt && !f.trashKey && f.storage === 's3' && f.storageKey
      && (!(maxBytes > 0) || (f.size || 0) <= maxBytes)
      && !rows.some((o) => o.id !== f.id && holds(o, f.storageKey)))
    .sort((a, b) => a.deletedAt - b.deletedAt)
    .slice(0, limit)
    .map(copy);
}
// As the real one: only while it is still trashed, and — when the caller says
// which trash_key it decided from — only while it still has that one.
export async function restoreFile(id, { storageKey = null, name = null, trashKey } = {}) {
  const row = s().files.get(id);
  if (!row || !row.deletedAt) return null;
  if (trashKey !== undefined && (row.trashKey ?? null) !== (trashKey ?? null)) return null;
  if (storageKey) followTranscripts(id, storageKey);
  Object.assign(row, {
    deletedAt: null, trashKey: null, deletedBy: null,
    storageKey: storageKey ?? row.storageKey, name: name ?? row.name,
  });
  touch(row);
  return copy(row);
}
// As the real one: trashed rows the principal could see (canAccessFile, the
// drive's read rule included) and could have deleted (modifiableFileIds,
// files.delete), newest deletion first, keyset-paged on (deletedAt, id).
export async function listTrashForUser(p = {}, { before = null, ids = null, limit = 50 } = {}) {
  let rows = [...s().files.values()].filter((f) => f.deletedAt);
  if (Array.isArray(ids)) rows = rows.filter((f) => ids.includes(f.id));
  rows.sort((a, b) => (b.deletedAt - a.deletedAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  if (before) rows = rows.filter((f) => f.deletedAt < before.deletedAt || (f.deletedAt === before.deletedAt && f.id < before.id));
  const seen = [];
  for (const f of rows) if (await canAccessFile(f, p)) seen.push(f);
  const mine = await modifiableFileIds(seen, p, { action: 'files.delete' });
  const kept = seen.filter((f) => mine.has(f.id));
  const n = Math.max(1, Math.min(Number(limit) || 50, 200));
  const last = kept[n - 1];
  return { files: kept.slice(0, n).map(copy), cursor: kept.length > n ? { deletedAt: last.deletedAt, id: last.id } : null };
}
export async function deleteFile(id) {
  s().tombstones.push({ id, seq: nextSeq() });
  s().files.delete(id);
  // As the real one: a purge takes the file's dependents with it.
  deleteProxyRow(id);
  return { ok: true };
}
export async function getTrashedFiles(ids = []) { return ids.map((id) => s().files.get(id)).filter((f) => f?.deletedAt).map(copy); }
// As the real one: a trashed file whose object has moved no longer holds its old key.
const holds = (f, key) => (f.storageKey === key && (!f.deletedAt || !f.trashKey)) || f.trashKey === key;
export async function storageKeyInUse(key, { exceptId = null } = {}) {
  return [...s().files.values()].some((f) => holds(f, key) && f.id !== (exceptId || ''));
}
export async function storageKeysInUse(keys = []) {
  const rows = [...s().files.values()];
  return new Set(keys.filter((k) => k && rows.some((f) => holds(f, k))));
}
const moveCopies = () => (s().moveCopies ||= new Map());
export async function noteFolderMoveCopies(moves = []) {
  for (const m of moves) if (m?.fromKey && m?.toKey) moveCopies().set(m.toKey, m.fromKey);
}
// As lib/db.js: a key noted for a key outside the drive (`within`) is left be.
export async function claimFolderMoveCopies(moves = [], { within } = {}) {
  const refused = [];
  for (const m of moves) {
    if (!m?.fromKey || !m?.toKey) continue;
    const was = moveCopies().get(m.toKey);
    if (was != null && was !== m.fromKey && !String(was).startsWith(within)) { refused.push(m.toKey); continue; }
    moveCopies().set(m.toKey, m.fromKey);
  }
  return refused;
}
export async function folderMoveCopiesAt(toKeys = []) {
  return new Map(toKeys.filter((k) => moveCopies().has(k)).map((k) => [k, moveCopies().get(k)]));
}
export async function forgetFolderMoveCopies(toKeys = []) {
  for (const k of toKeys) moveCopies().delete(k);
}
export async function unreferencedPreviewKeys({ thumbKeys = [], posterKeys = [] } = {}) {
  const rows = [...s().files.values()];
  return [
    ...thumbKeys.filter((k) => !rows.some((f) => f.thumbnailKey === k)),
    ...posterKeys.filter((k) => !rows.some((f) => f.posterKey === k)),
  ];
}
export async function previewKeysInUse(keys = [], { exceptId = null } = {}) {
  const rows = [...s().files.values()].filter((f) => f.id !== exceptId);
  return new Set(keys.filter((k) => k && rows.some((f) => [f.thumbnailKey, f.posterKey, f.filmstripKey].includes(k))));
}
export async function usedBytesBy(email) {
  return live().filter((f) => norm(f.createdBy) === norm(email)).reduce((n, f) => n + (Number(f.size) || 0), 0);
}
export async function countFilesUnderPrefix(prefix) {
  const p = `${clean(prefix)}/`;
  const rows = live().filter((f) => String(f.storageKey || '').startsWith(p));
  return { files: rows.length, bytes: rows.reduce((n, f) => n + (Number(f.size) || 0), 0) };
}
export async function listFilesForUser(opts = {}, p = {}) {
  const sp = opts.storagePrefix ? `${clean(opts.storagePrefix)}/` : null;
  const files = [];
  for (const f of live()) {
    if (sp && !String(f.storageKey || '').startsWith(sp)) continue;
    if (opts.folder !== undefined && f.folder !== opts.folder) continue;
    if (await canAccessFile(f, p)) files.push(copy(f));
  }
  return { files, cursor: null, total: files.length };
}
export const listFolderPictures = async (folders) => folders.map(() => []);
export async function listFileFoldersForUser(p = {}, opts = {}) {
  const { files } = await listFilesForUser({ storagePrefix: opts.storagePrefix }, p);
  const counts = new Map();
  for (const f of files) if (f.folder) counts.set(f.folder, (counts.get(f.folder) || 0) + 1);
  const tag = clean(opts.filespace);
  for (const { tag: t, name } of rowsOf()) if (t === tag && !counts.has(name)) counts.set(name, 0);
  return [...counts].sort().map(([folder, count]) => ({ folder, count }));
}

// ── issued upload keys and resumable uploads ──
export async function issueUploadKey(key, email, { bucket = '', replaceOf = null } = {}) {
  s().uploadKeys.set(`${key}|${norm(email)}`, { bucket: String(bucket || ''), issuedAt: now(), replaceOf: replaceOf || null });
}
export async function claimUploadKey(key, email, { replaceOf = null } = {}) {
  const k = `${key}|${norm(email)}`;
  const row = s().uploadKeys.get(k);
  if (!row || row.issuedAt < now() - UPLOAD_KEY_TTL_MS || (row.replaceOf || null) !== (replaceOf || null)) return null;
  s().uploadKeys.delete(k);
  return { bucket: row.bucket };
}
// As the SQL: held by an unexpired key someone else holds, or one bound to
// new contents — or any, when the asker wants a key for new contents.
export async function uploadKeyHeld(key, { by = null, forReplacement = false } = {}) {
  for (const [k, row] of s().uploadKeys) {
    const at = k.lastIndexOf('|');
    if (k.slice(0, at) !== key || row.issuedAt < now() - UPLOAD_KEY_TTL_MS) continue;
    if (forReplacement || row.replaceOf || k.slice(at + 1) !== norm(by)) return true;
  }
  return false;
}
export async function createUpload(data = {}) {
  const row = {
    id: crypto.randomUUID(), uploadId: data.uploadId, storageKey: data.storageKey, filename: data.filename,
    size: data.size != null ? Number(data.size) : null, mime: data.mime || null, folder: data.folder || '',
    filespaceId: data.filespaceId || null, partSize: Number(data.partSize), replaceOf: data.replaceOf || null,
    createdBy: norm(data.createdBy), createdAt: now(), updatedAt: now(),
  };
  s().uploads.set(row.id, row);
  return copy(row);
}
export async function getUpload(id, email) {
  const row = s().uploads.get(id);
  return row && row.createdBy === norm(email) ? copy(row) : null;
}
export async function touchUpload() {}
export async function deleteUpload(id) { s().uploads.delete(id); return { ok: true, id }; }
export async function listUploads(email) { return [...s().uploads.values()].filter((u) => u.createdBy === norm(email)).map(copy); }

// ── folders ──
// s().folders: Map `${tag}\u0000${name}` → { tag, name } (a control
// character can never be in a folder name, lib/folder-ops.js).
const fkey = (tag, name) => `${tag}\u0000${name}`;
const rowsOf = () => [...s().folders.values()];
const nameTaken = (tag, name) => rowsOf().some((r) => r.name === name && (r.tag === tag || s().globalNames));
function addFolder(path, tag) {
  let p = '';
  let made = false;
  for (const seg of path.split('/')) {
    p = p ? `${p}/${seg}` : seg;
    const inserted = !nameTaken(tag, p);
    if (inserted) s().folders.set(fkey(tag, p), { tag, name: p });
    if (p === path) made = inserted;
  }
  return made;
}
export async function createFolder(name, { filespace } = {}) {
  const tag = String(filespace || '');
  const created = addFolder(clean(name), tag);
  return { name: clean(name), created, existed: !created && s().folders.has(fkey(tag, clean(name))) };
}
export async function listFolderRowsUnder(name, { tag = '' } = {}) {
  return rowsOf().filter((r) => r.tag === tag && r.name.startsWith(`${name}/`)).map((r) => r.name);
}
export async function folderPathInUse(path, { tag = '', prefix = null } = {}) {
  const within = prefix ? `${clean(prefix)}/` : null;
  return rowsOf().some((r) => r.tag === tag && under(r.name, path))
    || live().some((f) => under(f.folder, path) && (!within || String(f.storageKey || '').startsWith(within)));
}
export async function folderPathsInUse(paths = [], scope = {}) {
  const out = new Set();
  for (const p of paths) if (p && await folderPathInUse(p, scope)) out.add(p);
  return out;
}
export async function renameSpreadsGrants(from, to, { tag = '', outside = 0 } = {}) {
  if (tag && (outside > 0 || rowsOf().some((r) => r.tag !== tag && under(r.name, from)))) return false;
  const granted = (s().folderGrants || []).some((g) => under(g, from));
  return granted && (rowsOf().some((r) => r.tag !== tag && under(r.name, to)) || live().some((f) => under(f.folder, to)));
}
export async function listFolderSubtreeFiles(folder) {
  if (!folder) return [];
  return live().filter((f) => under(f.folder, folder)).map((f) => ({
    id: f.id, name: f.name, folder: f.folder, storage: f.storage, storageKey: f.storageKey,
    thumbnailKey: f.thumbnailKey, posterKey: f.posterKey, filmstripKey: f.filmstripKey,
  }));
}
export async function renameFolder(from, to, { tag = '', moves = [], catalog = [] } = {}) {
  // As the one statement: a new key another file holds, and nothing moves.
  const taken = moves.find((m) => m.toKey && [...s().files.values()].some((o) => o.id !== m.id && holds(o, m.toKey)));
  if (taken) throw Object.assign(new Error(`A file is already stored at ${taken.toKey}.`), { code: 'taken', key: taken.toKey });
  const mine = rowsOf().filter((r) => r.tag === tag && under(r.name, from));
  // As the one statement: every row lands, or the whole rename fails.
  for (const r of mine) {
    const next = to + r.name.slice(from.length);
    if (nameTaken(tag, next) && !mine.some((m) => m.name === next)) throw new Error('duplicate key value violates unique constraint');
  }
  let files = 0;
  for (const m of [...moves, ...catalog]) {
    const row = s().files.get(m.id);
    if (!row || row.deletedAt) continue;
    if (m.toKey) followTranscripts(m.id, m.toKey);
    Object.assign(row, { folder: m.folder, storageKey: m.toKey || row.storageKey });
    touch(row);
    files++;
  }
  for (const r of mine) s().folders.delete(fkey(tag, r.name));
  for (const r of mine) {
    const name = to + r.name.slice(from.length);
    s().folders.set(fkey(tag, name), { tag, name });
  }
  const parent = to.includes('/') ? to.slice(0, to.lastIndexOf('/')) : '';
  if (parent) addFolder(parent, tag);
  if (!s().folders.has(fkey(tag, to)) && !nameTaken(tag, to)) s().folders.set(fkey(tag, to), { tag, name: to });
  return { ok: true, from, to, files, folders: mine.length };
}
export async function deleteFolderRows(name, { tag = '' } = {}) {
  for (const r of rowsOf()) if (r.tag === tag && under(r.name, name)) s().folders.delete(fkey(tag, r.name));
  return { ok: true, remaining: live().filter((f) => under(f.folder, name)).length };
}
// Starred folders follow a rename and go with a delete; nothing here reads them.
export async function renameFolderStars() {}
export async function deleteFolderStars() {}

// ── what the storage layer and the write routes read besides ──
// Every drive, as the storage layer reads them (listDriveStorage: with
// their secrets; these have none, so every one is the base bucket's).
export async function listDriveStorage() { return s().drives.map((d) => copy(d)); }
export async function listFilespaces() { return s().drives.map((d) => copy(d)); }
// The stored spellings (non-ASCII paths) of a scope, and the canonical path:
// the same composition as lib/db.js, over the store.
export async function folderSpellings({ tag = '', prefix = null } = {}) {
  const within = prefix ? `${clean(prefix)}/` : null;
  const nonAscii = (p) => /[^\x00-\x7f]/.test(p);
  return [...new Set([
    ...live().filter((f) => nonAscii(f.folder || '') && (!within || String(f.storageKey || '').startsWith(within))).map((f) => f.folder),
    ...rowsOf().filter((r) => r.tag === clean(tag) && nonAscii(r.name)).map((r) => r.name),
  ])];
}
export async function canonicalFolder(path, { tag = '', prefix = null } = {}) {
  const { cleanFolder, nfc, isAscii, respellPath } = await import('../../lib/folder-ops.js');
  const c = nfc(cleanFolder(path));
  if (!c || isAscii(c)) return c;
  return respellPath(c, await folderSpellings({ tag, prefix }));
}
// ── folder links ──
// What lib/folder-links.js's queries answer, from its own pure rule
// (fileInLink) over the store: a page of a folder's files by name then id,
// its subfolders with what they hold, one file. The SQL is
// test/folder-shares-api.test.js's, against a real database.
const linked = (scope) => live().filter((f) => fileInLink(f, scope));
const byNameThenId = (a, b) => (a.name === b.name ? (a.id < b.id ? -1 : 1) : (a.name < b.name ? -1 : 1));
export async function listFolderLinkFiles(scope, { at, cursor = null, limit = 100 } = {}) {
  const after = (f) => !cursor || f.name > cursor.value || (f.name === cursor.value && f.id > cursor.id);
  const page = linked(scope).filter((f) => f.folder === at).sort(byNameThenId).filter(after).slice(0, limit);
  const last = page.length === limit ? page[page.length - 1] : null;
  return { files: page.map(copy), cursor: last ? { value: last.name, id: last.id } : null };
}
export async function countFolderLinkFiles(scope, { at } = {}) {
  return linked(scope).filter((f) => f.folder === at).length;
}
export async function listFolderLinkFolders(scope, { at } = {}) {
  const counts = new Map();
  for (const f of linked(scope)) {
    if (!f.folder.startsWith(`${at}/`)) continue;
    const name = f.folder.slice(at.length + 1).split('/')[0];
    if (name) counts.set(name, (counts.get(name) || 0) + 1);
  }
  return [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, count]) => ({ name, count }));
}
export async function getFolderLinkFile(scope, id) {
  const f = s().files.get(String(id));
  return f && fileInLink(f, scope) ? copy(f) : null;
}
export async function folderLinkRootExists(scope) {
  return linked(scope).length > 0 || s().folders.has(fkey(scope.tag, scope.root));
}

// Who sees which files: the listing's rule, as far as this store keeps it —
// an admin every one; anyone else a file they made, or one visible to all.
export async function visibleFileIds(ids, principal = {}) {
  const list = (ids || []).map(String);
  if (principal.isAdmin) return new Set(list);
  const me = norm(principal.email);
  return new Set(list.filter((id) => {
    const f = s().files.get(id);
    return f && ((f.visibility ?? 'org') === 'org' || norm(f.createdBy) === me);
  }));
}

// Collections: s().collections, when a test keeps any ({ id, driveId, name,
// match, rules, … }), as lib/db.js's table keeps them.
const collectionsOf = () => (s().collections ||= []);
const collectionById = (id) => collectionsOf().find((x) => x.id === String(id)) || null;
export async function getCollection(id) { return copy(collectionById(id)); }
export async function listCollections() { return collectionsOf().map(copy); }
export async function createCollection({ name, driveId = '', match = 'all', rules = [] }, { createdBy = null } = {}) {
  const c = { id: randomUUID(), driveId: driveId || '', name, match, rules, createdBy, createdAt: s().now, updatedAt: s().now };
  collectionsOf().push(c);
  return copy(c);
}
export async function updateCollection(id, { name, match, rules }) {
  const c = collectionById(id);
  if (c) Object.assign(c, { name, match, rules, updatedAt: s().now });
  return copy(c);
}
export async function deleteCollection(id, { driveId = null } = {}) {
  s().beforeDelete?.(); // a test's change landing between the check and the delete
  const list = collectionsOf();
  const i = list.findIndex((x) => x.id === String(id) && (driveId === null || x.driveId === driveId));
  if (i < 0) return false;
  list.splice(i, 1);
  return true;
}
// With `from`, only while it is still there; with `free`, only while the
// name is free in the drive (lib/db.js moveCollection).
export async function moveCollection(id, { driveId, name, from = null, free = false }) {
  s().beforeMove?.(); // a test's change landing between choosing the name and the move
  const c = collectionById(id);
  if (!c || (from !== null && c.driveId !== from)) return null;
  const to = String(driveId || '');
  if (free && collectionsOf().some((o) => o.id !== c.id && o.driveId === to && o.name.toLowerCase() === String(name).toLowerCase())) return null;
  Object.assign(c, { driveId: to, name });
  return copy(c);
}
// The drives a person may pick, as lib/db.js answers: every one for an
// admin, as owner; a member's by grant. `drivesUnreadable` makes the read
// fail, which `strict` throws and the forgiving read hides as none.
export async function listFilespacesForSpace(email, principal = null, { strict = false } = {}) {
  if (s().drivesUnreadable) {
    if (strict) throw new Error('the drives could not be read');
    return [];
  }
  if (principal?.isAdmin) return s().drives.map((d) => ({ ...copy(d), role: 'owner' }));
  const roles = principal?.driveScope?.roles || {};
  return s().drives.filter((d) => roles[d.id]).map((d) => ({ ...copy(d), role: roles[d.id] }));
}
export async function getFilespace(id) { return copy(drive(id)); }

// ── moving the files outside every drive into one (app/api/admin/library/move) ──
// lib/db.js's rule for which files the move takes (looseFile), from the same
// patterns; the re-key with its WHERE clause; the notes and the lease; and
// the library's folders, folder links and stars following the files as the
// one statement moves them. The SQL itself is test/library-move-db.test.js's,
// against a real database.
const inDrives = (key, prefixes) => (prefixes || []).some((p) => clean(p) && String(key || '').startsWith(`${clean(p)}/`));
const looseRows = (prefixes, visibility = null) => live().filter((f) => f.storage === 's3' && f.storageKey
  && !inDrives(f.storageKey, prefixes)
  && !new RegExp(RESERVED_SEGMENT_RE, 'i').test(f.storageKey)
  && !new RegExp(THUMB_ARTIFACT_RE).test(f.storageKey)
  && !new RegExp(SYSTEM_KEY_RE).test(f.storageKey)
  && ![...s().files.values()].some((t) => t.thumbnailKey === f.storageKey)
  && (visibility == null || (f.visibility === 'org') === (visibility === 'org')));
const usage = (rows) => ({ files: rows.length, bytes: rows.reduce((n, f) => n + (Number(f.size) || 0), 0) });
export async function listDrivePrefixes() { return s().drives.map((d) => ({ id: d.id, name: d.name || '', prefix: d.prefix || '' })); }
export async function libraryUsage({ drivePrefixes = null } = {}) {
  return usage(live().filter((f) => !Array.isArray(drivePrefixes) || !inDrives(f.storageKey, drivePrefixes)));
}
export async function countLooseFiles({ drivePrefixes = [], visibility = null } = {}) { return usage(looseRows(drivePrefixes, visibility)); }
export async function listLooseFiles({ drivePrefixes = [], after = '', limit = 200, visibility = null } = {}) {
  return looseRows(drivePrefixes, visibility)
    .filter((f) => f.id > String(after || ''))
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .slice(0, limit)
    .map((f) => ({ id: f.id, name: f.name, folder: f.folder || '', size: f.size, storageKey: f.storageKey }));
}
export async function moveLooseFile(id, { fromKey, toKey, folder = '', name = null, url = null } = {}) {
  const row = s().files.get(String(id));
  if (!row || row.deletedAt || row.storageKey !== fromKey) return false;
  // As the SQL: never onto a key another file holds.
  if ([...s().files.values()].some((o) => o.id !== row.id && holds(o, toKey))) return false;
  followTranscripts(row.id, toKey);
  const proxy = s().proxies?.get(row.id);
  if (proxy && proxy.sourceKey === fromKey) proxy.sourceKey = toKey;
  Object.assign(row, { storageKey: toKey, folder, name: name ?? row.name, url: url ?? row.url });
  touch(row);
  return true;
}
export async function foldersOutsideDrives({ drivePrefixes = [] } = {}) {
  return [...new Set(live().filter((f) => f.folder && !inDrives(f.storageKey, drivePrefixes)
    && !new RegExp(RESERVED_SEGMENT_RE, 'i').test(f.storageKey || '')
    && !new RegExp(THUMB_ARTIFACT_RE).test(f.storageKey || '')
    && !new RegExp(SYSTEM_KEY_RE).test(f.storageKey || '')).map((f) => f.folder))];
}
export async function libraryMoveNotes({ drivePrefixes = [], after = '', limit = 500 } = {}) {
  return [...moveCopies()]
    .filter(([to, from]) => inDrives(to, drivePrefixes) && !inDrives(from, drivePrefixes) && to > String(after || ''))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .slice(0, limit)
    .map(([toKey, fromKey]) => ({ toKey, fromKey, notedAt: 0 }));
}
export async function claimFolderMoveCopy({ fromKey, toKey } = {}) {
  const was = moveCopies().get(toKey);
  if (was != null && was !== fromKey) return false;
  moveCopies().set(toKey, fromKey);
  return true;
}
// The lease, in s().settings as lib/db.js keeps it.
export async function claimLibraryMove({ call, by = null, ms } = {}) {
  const was = s().settings.get('library.move') || null;
  if (was && Number(was.until) >= now()) return null;
  s().settings.set('library.move', { ...(was || {}), call, by: by ? norm(by) : null, until: now() + ms });
  return copy(was || {});
}
export async function updateLibraryMove(call, { until, run } = {}) {
  const v = s().settings.get('library.move');
  if (!v || v.call !== call) return false;
  if (until !== undefined) v.until = Number(until) || 0;
  if (run === null) delete v.run;
  else if (run) v.run = copy(run);
  return true;
}
export async function libraryMoveRun() {
  const v = s().settings.get('library.move');
  return v && v.run ? copy(v.run) : null;
}
// s().stars: [{ owner, driveId, folder }]; s().shares: token → a link's row, snake_case.
export async function libraryFolderState({ from = { tag: '', driveId: '' } } = {}) {
  const fromTag = clean(from.tag);
  return {
    rows: rowsOf().filter((r) => r.tag === fromTag).sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((r) => ({ name: r.name, tags: r.tags || [], metadata: r.metadata || {} })),
    links: [...(s().shares?.values() || [])].filter((l) => l.kind === 'folder' && (l.storage_prefix ?? null) === (fromTag || null))
      .map((l) => ({ token: l.token, folder: l.folder })),
    stars: [...new Set((s().stars || []).filter((st) => st.driveId === String(from.driveId || '')).map((st) => st.folder))].sort(),
  };
}
export async function moveFoldersIntoDrive({ tag, driveId, folders = [], links = [], stars = [], under = '', from = { tag: '', driveId: '' } } = {}) {
  const to = clean(tag);
  const fromTag = clean(from.tag);
  const u = clean(under);
  let moved = 0;
  let copied = 0;
  for (const g of folders.filter((x) => x?.dest && x?.keep)) {
    const twin = s().folders.get(fkey(to, g.dest));
    const mine = [...new Set([g.keep, ...(g.names || [])])].filter((n) => s().folders.has(fkey(fromTag, n)));
    if (!mine.length) continue;
    if (twin) {
      // The drive's row stays, taking on the library's tags and metadata; its own values win.
      if (g.tags?.length || Object.keys(g.metadata || {}).length) {
        twin.tags = [...new Set([...(twin.tags || []), ...(g.tags || [])])].sort();
        twin.metadata = { ...(g.metadata || {}), ...(twin.metadata || {}) };
        if (g.copy) copied++;
      }
    } else if (mine.includes(g.keep)) {
      const r = s().folders.get(fkey(fromTag, g.keep));
      const { tags: _t, metadata: _m, ...rest } = r;
      s().folders.set(fkey(to, g.dest), {
        ...rest, tag: to, name: g.dest,
        ...(g.tags?.length && { tags: [...g.tags] }),
        ...(Object.keys(g.metadata || {}).length && { metadata: { ...g.metadata } }),
      });
      if (g.copy) copied++;
    }
    // A copied group's rows stay: files outside every drive are still in them.
    if (g.copy) continue;
    for (const n of mine) s().folders.delete(fkey(fromTag, n));
    moved += mine.length;
  }
  if (u) addFolder(u, to);
  let carried = 0;
  for (const l of links.filter((x) => x?.token && x?.dest)) {
    const row = s().shares?.get(l.token);
    if (!row || row.kind !== 'folder' || (row.storage_prefix ?? null) !== (fromTag || null)) continue;
    Object.assign(row, { storage_prefix: to, folder: l.dest });
    carried++;
  }
  let starred = 0;
  const list = s().stars || [];
  const destOf = new Map(stars.filter((x) => x?.folder && x?.dest).map((x) => [x.folder, x.dest]));
  for (const st of [...list].sort((a, b) => (a.folder < b.folder ? -1 : 1))) {
    if (st.driveId !== String(from.driveId || '') || !destOf.has(st.folder)) continue;
    const dest = destOf.get(st.folder);
    const kept = list.some((t) => t.owner === st.owner && t.driveId === driveId && t.folder === dest);
    if (kept) list.splice(list.indexOf(st), 1);
    else Object.assign(st, { driveId, folder: dest });
    starred++;
  }
  return { folders: moved, copied, links: carried, stars: starred };
}
