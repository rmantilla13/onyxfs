import { NextResponse } from 'next/server';
import {
  updateFile, softDeleteFile, deleteFile, getFileById, getFileMetadataSchema,
  canModifyFile, canAccessFile, setFileStorageKey, getFilespaceForWrite, storageKeyInUse, proxyKeysFor, canonicalFolder,
} from '@/lib/db';
import { requirePrincipal, can, refusal } from '@/lib/authz';
import {
  getStorageConfig, storageMode, s3MoveObject, s3DeleteObject, presignFileUrls,
  cfgForFilespace, folderToKeyPath, s3UniqueKey, s3ObjectExists, safeObjectName, storageForKey,
} from '@/lib/storage';
import { previewKeysOf, dropUnusedPreviews } from '@/lib/preview-gc';
import { driveHoldingKey } from '@/lib/drive-storage';
import { normalizeSchema, validateMetadataPatch } from '@/lib/dam';
import { keyFor, fileNameProblem, nfc } from '@/lib/folder-ops';
import { ifMatchVersion, fileDate } from '@/lib/file-record';
import { moveTrashedObject } from '@/lib/trash-move';
import { afterResponse } from '@/lib/after-response';

export const runtime = 'nodejs';
// A trashed file's object moves to the trash after DELETE answers
// (lib/after-response.js), within this function's life.
export const maxDuration = 60;

// Long enough that a video paused mid-watch still seeks when it resumes. The
// listing signs for an hour, which is right for a thumbnail; a player issues
// a range request per seek, so an expired URL there fails as the browser's
// generic media error with nothing to explain it. Six hours is what
// s3PresignGet already documents as the playable-video default.
const DETAIL_URL_TTL = 21600;

/**
 * GET /api/files/[id] — one file, authorized and presigned for playback.
 *
 * Every method here takes the browser's session or Onyx for Mac's bearer
 * token (requirePrincipal(req): the same principal either way, and a token
 * only for a role that may use the desktop app).
 */
export async function GET(req, { params }) {
  const g = await requirePrincipal(req);
  if (g.error) return g.error;
  const { principal } = g;

  const file = await getFileById(params.id);
  // A trashed file is gone until it is restored: its row waits for the purge,
  // and a URL minted for it now would outlive the decision to delete it.
  if (!file || file.deletedAt) return NextResponse.json({ error: 'File not found' }, { status: 404 });

  // Authorize → presign, in that order, so a URL is never minted for a file
  // the caller may not have.
  if (!(await canAccessFile(file, principal))) return NextResponse.json({ error: 'No access' }, { status: 403 });

  const [signed] = await presignFileUrls([file], { expiresIn: DETAIL_URL_TTL });
  return NextResponse.json({
    file: signed,
    // The detail view hides the controls it would only get a 403 from.
    canWrite: await canModifyFile(file, principal),
  });
}

/**
 * PATCH /api/files/[id] — rename / move / tag / note / metadata, and the
 * file's own created date (`fileCreatedAt`, epoch ms): a Mac learns a copy's
 * only after Finder has closed it, which may be after its upload.
 *
 * Authorized per file, not merely per session. Being signed in used to be the
 * whole check here, which meant any member could rename or re-tag anything in
 * the workspace by id. canModifyFile is a WRITE check and deliberately
 * stricter than the canAccessFile used for reads — see the note above it in
 * lib/db.js.
 *
 * Optionally conditional: `If-Match: <version>` (the `version` the client last
 * saw on the row) makes the write fail with 409 instead of clobbering someone
 * else's edit. The web UI does not send it yet, so an absent header is an
 * unconditional write, exactly as before.
 *
 * A folder change is a MOVE, and moves the object too — see below.
 */
export async function PATCH(req, { params }) {
  const g = await requirePrincipal(req);
  if (g.error) return g.error;
  const { principal, email } = g;
  const { id } = params;
  let body = {};
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'Bad request' }, { status: 400 }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  }
  // Never from here. The listing presigns whatever a row's thumbnail points
  // at, so a key or URL taken from the client would let anyone who can edit
  // one file mint a download link for any object in the bucket — another
  // drive's included. Thumbnails are recorded by PUT /api/files/[id]/thumbnail
  // and POST /api/files, which accept only a key the server named.
  delete body.thumbnailKey;
  delete body.thumbnailUrl;

  const existing = await getFileById(id);
  if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  // The role (files.edit), the flag for a metadata edit, and then the file
  // itself: its drive, its creator, its grants.
  const allowed = can(principal, 'files.edit', { metadata: body.metadata !== undefined });
  if (!allowed.ok) return refusal(allowed);
  if (!(await canModifyFile(existing, principal))) {
    return NextResponse.json({ error: 'No access' }, { status: 403 });
  }

  const want = ifMatchVersion(req.headers.get('if-match'));
  if (want !== undefined && want !== Number(existing.version)) {
    // Hand back the row as it now stands, not just the number, so a client can
    // merge its edit against reality instead of re-fetching and guessing.
    return NextResponse.json({
      error: 'This file changed since you loaded it.',
      code: 'version_mismatch',
      currentVersion: Number(existing.version),
      file: existing,
    }, { status: 409 });
  }

  // Sanitize the metadata object against the field schema (drop unknown keys /
  // coerce types) so only valid fields are stored. Read fresh: the settings
  // cache is per instance, and a field an admin added a moment ago on another
  // instance would otherwise be an "unknown key" here and silently dropped.
  if (body.metadata !== undefined) {
    const schema = normalizeSchema(await getFileMetadataSchema({ fresh: true }));
    body.metadata = validateMetadataPatch(body.metadata, schema);
  }

  // New names composed (NFC), and a destination folder spelled as the one
  // already there in the file's drive (canonicalFolder): a Mac names both
  // composed, whatever the stored spelling.
  if (typeof body.name === 'string') body.name = nfc(body.name);
  // Only a date that could be the file's (fileDate); anything else is dropped.
  if (body.fileCreatedAt !== undefined) body.fileCreatedAt = fileDate(body.fileCreatedAt);
  if (body.folder !== undefined && body.folder !== null) {
    const home = await driveHoldingKey(existing.storageKey);
    body.folder = await canonicalFolder(String(body.folder), home ? { tag: home.prefix, prefix: home.prefix } : {});
  }

  // The object key encodes the folder, so changing `files.folder` alone leaves
  // the bucket where it was: the web and a mounted drive disagree, and the next
  // folder rename — which re-keys by folder prefix — re-keys the wrong set.
  const movingTo = body.folder !== undefined && String(body.folder) !== String(existing.folder || '')
    ? String(body.folder)
    : null;
  // Left undefined while the question does not arise (no move, or nothing in
  // the bucket to move); set to false only when the catalog moved without the
  // bytes, which is the one case a UI has to surface.
  let objectMoved;
  // A row that shares its object with another file — recorded before POST
  // /api/files refused a key already in use — moves in the catalog only.
  // Moving the bytes would take them out from under the other file.
  const renaming = body.name !== undefined && body.name !== existing.name;
  const sharedObject = (movingTo !== null || renaming) && existing.storage === 's3' && existing.storageKey
    ? await storageKeyInUse(existing.storageKey, { exceptId: id })
    : false;

  // A rename on its own. The object's key ends in its name, so renaming only
  // the row would leave a mounted drive showing the old one; the key follows
  // when the object sits where this scope's uploads put it.
  if (body.name !== undefined) {
    const problem = fileNameProblem(body.name);
    if (problem) return NextResponse.json({ error: problem }, { status: 400 });
    body.name = String(body.name).trim();
  }
  const renamingTo = movingTo === null && body.name !== undefined && body.name !== existing.name ? body.name : null;
  if (renamingTo !== null && sharedObject) {
    objectMoved = false;
  } else if (renamingTo !== null && existing.storage === 's3' && existing.storageKey) {
    const base = await getStorageConfig();
    if (storageMode(base) === 's3') {
      const filespaceId = body.filespaceId || new URL(req.url).searchParams.get('filespace') || null;
      // Writing under a drive's prefix takes an editor of it. Naming no
      // drive, the file's own drive: the write was allowed on the file
      // (canModifyFile, above), and the object is renamed where it is.
      const fs = filespaceId ? await getFilespaceForWrite(email, filespaceId, principal) : await driveHoldingKey(existing.storageKey);
      if (filespaceId && !fs) return NextResponse.json({ error: 'You can view this drive but not change it.' }, { status: 403 });
      const cfg = fs ? cfgForFilespace(base, fs) : base;
      const root = (fs ? String(fs.prefix || '') : String(base.prefix || 'files')).replace(/^\/+|\/+$/g, '');
      const dir = existing.storageKey.slice(0, existing.storageKey.lastIndexOf('/') + 1);
      if (root && existing.storageKey.startsWith(`${root}/`)) {
        const newKey = `${dir}${safeObjectName(renamingTo)}`;
        if (newKey !== existing.storageKey) {
          // Refuse rather than rename to "name (2)": the person asked for this
          // name, and silently getting another is worse than being told.
          if (await s3ObjectExists(cfg, newKey).catch(() => false)) {
            return NextResponse.json({ error: `A file called “${renamingTo}” is already stored in this folder.` }, { status: 409 });
          }
          try {
            await s3MoveObject(cfg, existing.storageKey, newKey, { size: existing.size });
          } catch (e) {
            return NextResponse.json({ error: `Could not rename the stored object: ${e.message}` }, { status: 500 });
          }
          try {
            await setFileStorageKey(id, newKey);
          } catch (e) {
            return NextResponse.json({
              error: `The object was renamed but its new key could not be recorded (${e.message}). It is now at ${newKey}.`,
            }, { status: 500 });
          }
        }
        objectMoved = true;
      } else {
        // Another filespace's object, seen from here: rename the row only.
        objectMoved = false;
      }
    }
  }

  try {
    if (movingTo !== null && sharedObject) {
      objectMoved = false;
    } else if (movingTo !== null && existing.storage === 's3' && existing.storageKey) {
      const base = await getStorageConfig();
      // Scope comes from the body like the folders route; the list route spells
      // the same thing ?filespace=, so accept either rather than silently
      // downgrading a scoped move to a catalog-only one.
      const filespaceId = body.filespaceId || new URL(req.url).searchParams.get('filespace') || null;
      // Writing under a drive's prefix takes an editor of it. Naming no
      // drive, a file in one moves within it: the move was allowed on the
      // file (canModifyFile, above), and the drive it sits in is known from
      // its key. Moved in the catalog alone it used to be, leaving the object
      // (and so a mounted drive, and the next folder rename) in the old folder.
      const fs = filespaceId ? await getFilespaceForWrite(email, filespaceId, principal) : await driveHoldingKey(existing.storageKey);
      if (filespaceId && !fs) return NextResponse.json({ error: 'You can view this drive but not change it.' }, { status: 403 });
      // Unscoped, the file is movable when its key sits where an unscoped
      // upload would have put it (`<base prefix>/<folder>/<name>`).
      const name0 = existing.storageKey.slice(existing.storageKey.lastIndexOf('/') + 1);
      const unscopedOk = !fs && existing.storageKey === keyFor(base.prefix || 'files', existing.folder, name0);
      if (storageMode(base) === 's3') {
        if (!fs && !unscopedOk) {
          // The catalog move still happens; the flag is how the UI can say so.
          objectMoved = false;
        } else {
          const cfg = fs ? cfgForFilespace(base, fs) : base;
          const prefix = (cfg.prefix || (fs ? '' : 'files')).replace(/^\/+|\/+$/g, '');
          const name = existing.storageKey.slice(existing.storageKey.lastIndexOf('/') + 1);
          let newKey = [prefix, folderToKeyPath(movingTo), name].filter(Boolean).join('/');
          // CopyObject overwrites. A file of the same name already in the
          // destination would silently lose its bytes to this one, so take the
          // next free name the way an upload does ("a (2).jpg"), and keep the
          // catalog name matching what a mounted drive shows.
          if (newKey !== existing.storageKey) {
            newKey = await s3UniqueKey(cfg, newKey);
            const landed = newKey.slice(newKey.lastIndexOf('/') + 1);
            if (landed !== name && existing.name === name && body.name === undefined) body.name = landed;
          }
          // True also when the key already reads right and nothing physical was
          // needed: what this reports is whether bucket and catalog agree.
          objectMoved = true;
          if (newKey !== existing.storageKey) {
            try {
              await s3MoveObject(cfg, existing.storageKey, newKey, { size: existing.size });
            } catch (e) {
              // Bytes first, and if the bytes do not move, nothing moves. The
              // folders route tolerates a partly-done bulk rename because the
              // alternative is abandoning hundreds of files mid-way; one file
              // has no such excuse, and a row pointing at a key that does not
              // exist is a file gone unreachable with no trace of where to.
              return NextResponse.json({ error: `Could not move the stored object: ${e.message}` }, { status: 500 });
            }
            try {
              // The old key died with the copy+delete, so record the new one
              // before the folder write rather than after it: ordered the other
              // way, a failure here would leave the row pointing at nothing.
              await setFileStorageKey(id, newKey);
            } catch (e) {
              return NextResponse.json({
                error: `The object moved but its new key could not be recorded (${e.message}). It is now at ${newKey}.`,
              }, { status: 500 });
            }
          }
        }
      }
    }

    const file = await updateFile(id, body);
    return NextResponse.json(objectMoved === undefined ? { file } : { file, objectMoved });
  } catch (e) {
    return NextResponse.json({ error: e.message || 'Update failed.' }, { status: 500 });
  }
}

/**
 * DELETE /api/files/[id]
 *
 * With the `trash` feature on (the default) this is a soft delete: on S3 the
 * object is MOVED out of its prefix into `_trash/<id>/<key>`, so it disappears
 * from a mounted drive too rather than lingering in Finder after being deleted
 * on the web. The catalog row is flagged, not removed, and the daily
 * maintenance cron purges both after the retention window.
 *
 * With `trash` off, the object and the row are removed immediately.
 *
 * Which of the two happens is decided HERE, from the server's own flag state —
 * never from a request parameter. Letting the caller pick would make a
 * disabled-trash deployment's safety net bypassable with a query string.
 */
export async function DELETE(req, { params }) {
  const g = await requirePrincipal(req);
  if (g.error) return g.error;
  const { principal, email } = g;
  const { id } = params;
  try {
    const file = await getFileById(id);
    if (!file) return NextResponse.json({ ok: true }); // already gone

    // Same write gate as PATCH, with deleting as its own capability. A
    // delete that only checks for a session is the most destructive
    // version of the same hole.
    const allowed = can(principal, 'files.delete');
    if (!allowed.ok) return refusal(allowed);
    if (!(await canModifyFile(file, principal, { action: 'files.delete' }))) {
      return NextResponse.json({ error: 'No access' }, { status: 403 });
    }
    // Already in the trash: a delete asked for again (a Mac retrying after
    // its answer was lost). Its object is at trash_key, not storage_key, so
    // going on would fail to move it — or, with the trash off, drop the row
    // and strand the object. It is deleted; say so. After the checks, so the
    // answer tells no one who could not delete it that it is there.
    if (file.deletedAt) return NextResponse.json({ ok: true, trashed: true });

    // Global, and read here: see the note above. A degraded read (flags
    // unreadable) keeps the trash, the reversible choice.
    const flags = principal.flags;
    const base = await getStorageConfig();
    // The object is moved or removed where it is: a drive in a bucket of its
    // own keeps it there (storageForKey), and asking the base bucket for it
    // failed every delete in such a drive.
    const cfg = file.storageKey ? await storageForKey(base, file.storageKey) : base;
    // A row sharing its object with another file (recorded before POST
    // /api/files refused a key in use) goes without it: the bytes are the
    // other file's too, and trashing or deleting them would break it. The
    // trash purge leaves such an object alone as well (purgeTarget).
    const onS3 = file.storage === 's3' && file.storageKey && storageMode(base) === 's3'
      && !(await storageKeyInUse(file.storageKey, { exceptId: id }));

    if (flags.trash === false) {
      if (onS3) {
        try {
          await s3DeleteObject(cfg, file.storageKey);
        } catch (e) {
          return NextResponse.json({ error: `Could not delete the stored object: ${e.message}` }, { status: 500 });
        }
      }
      // Read before the row goes: a proxy's key lives on its job row, which
      // deleteFile removes with the file.
      const proxyKeys = await proxyKeysFor([id]);
      await deleteFile(id);
      // Its previews go with it, once no other row points at them.
      await dropUnusedPreviews({ ...previewKeysOf(file), proxyKeys }, { cfg: base });
      return NextResponse.json({ ok: true, trashed: false });
    }

    // Gone at once: the row is trashed now, so every listing and device loses
    // it, and its object follows to the trash once this has answered
    // (lib/trash-move.js). Copying a video of several gigabytes used to keep
    // the delete waiting — and Finder with it — and past 5 GB failed it. Until
    // it moves the object waits at its key, which restore and the purge have
    // always handled; nothing can be written over it meanwhile (s3UniqueKey,
    // and an upload that wants the key moves it first).
    await softDeleteFile(id, { trashKey: null, deletedBy: email });
    if (onS3) afterResponse(`trash ${id}`, () => moveTrashedObject(id, { cfg }));
    return NextResponse.json({ ok: true, trashed: true });
  } catch (e) {
    return NextResponse.json({ error: e.message || 'Delete failed.' }, { status: 500 });
  }
}
