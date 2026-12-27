import { NextResponse } from 'next/server';
import { listTrashForUser, listFilespaces, getLiveFiles, modifiableFileIds, softDeleteFiles } from '@/lib/db';
import { moveTrashedObject } from '@/lib/trash-move';
import { afterResponse } from '@/lib/after-response';
import { settleLimit } from '@/lib/folder-ops';
import { requirePrincipal, can, refusal } from '@/lib/authz';
import { drivesHolding } from '@/lib/drive-access';
import { TRASH_RETENTION_DAYS } from '@/lib/storage-report';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const DAY = 24 * 60 * 60 * 1000;

/** "<deletedAt>:<id>" ↔ { deletedAt, id } — the keyset cursor for the next page. */
const encode = (c) => (c ? `${c.deletedAt}:${c.id}` : null);
function decode(raw) {
  const m = /^(\d+):(.+)$/.exec(String(raw || ''));
  return m ? { deletedAt: Number(m[1]), id: m[2] } : null;
}

/**
 * GET /api/files/trash?cursor= → { files, cursor, retentionDays }
 *
 * This person's Trash, newest first: the deleted files they could restore —
 * ones they could see, and could have deleted (lib/db.js listTrashForUser,
 * drives included). Each with its drive, who deleted it and when, and when
 * it is purged. No links: a trashed file is not opened, only put back.
 *
 * The `trash` flag is read here: with it off, a delete is final and there is
 * no Trash to list.
 */
export async function GET(req) {
  const g = await requirePrincipal(req);
  if (g.error) return g.error;
  const { principal } = g;
  if (principal.flags?.trash === false) return NextResponse.json({ error: 'The trash is turned off.' }, { status: 404 });
  const allowed = can(principal, 'files.delete');
  if (!allowed.ok) return refusal(allowed);
  try {
    const [{ files: rows, cursor }, drives] = await Promise.all([
      listTrashForUser(principal, { before: decode(new URL(req.url).searchParams.get('cursor')), limit: 50 }),
      listFilespaces(),
    ]);
    const files = rows.map((f) => {
      const drive = drivesHolding(f.storageKey, drives)[0] || null;
      return {
        id: f.id,
        name: f.name,
        folder: f.folder,
        kind: f.kind,
        mime: f.mime,
        size: f.size,
        drive: drive ? { id: drive.id, name: drive.name } : null,
        deletedAt: f.deletedAt,
        deletedBy: f.deletedBy,
        purgesAt: f.deletedAt ? f.deletedAt + TRASH_RETENTION_DAYS * DAY : null,
      };
    });
    return NextResponse.json({ files, cursor: encode(cursor), retentionDays: TRASH_RETENTION_DAYS });
  } catch (e) {
    console.warn('[trash] list failed:', e.message);
    return NextResponse.json({ error: 'The trash could not be read. Try again in a moment.' }, { status: 500 });
  }
}

const MAX = 200;
const S3_CONCURRENCY = 6;

/**
 * POST /api/files/trash { ids: [...] } → { trashed, refused }
 *
 * DELETE /api/files/[id] for a selection: up to MAX files checked and marked
 * together, instead of a request each. The same rules — the capability, then
 * the files this person may change — and the objects follow after the answer
 * (lib/trash-move.js). `trashed` are the files now in their Trash, those that
 * were there already included: a request sent again because its answer was lost
 * gets the same answer. `refused` are the files that are not theirs to delete.
 * With the `trash` flag off it is a 404 and nothing is deleted: a delete for
 * good is each file's own DELETE.
 */
export async function POST(req) {
  const g = await requirePrincipal(req);
  if (g.error) return g.error;
  const { principal, email } = g;
  if (principal.flags?.trash === false) return NextResponse.json({ error: 'The trash is turned off. Reload the page to delete for good.' }, { status: 404 });
  const allowed = can(principal, 'files.delete');
  if (!allowed.ok) return refusal(allowed);
  let body = {};
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'Bad request' }, { status: 400 }); }
  const ids = Array.isArray(body?.ids) ? [...new Set(body.ids.map(String).filter(Boolean))] : [];
  if (!ids.length || ids.length > MAX) return NextResponse.json({ error: `ids must be a list of 1 to ${MAX}.` }, { status: 400 });
  try {
    // An id that is not a live file is gone already, as DELETE /api/files/[id] answers.
    const files = await getLiveFiles(ids);
    const mine = await modifiableFileIds(files, principal, { action: 'files.delete' });
    const trashed = await softDeleteFiles(files.filter((f) => mine.has(f.id)).map((f) => f.id), { deletedBy: email });
    if (trashed.length) afterResponse(`trash ${trashed.length}`, () => settleLimit(trashed, S3_CONCURRENCY, (id) => moveTrashedObject(id)));
    const refused = files.filter((f) => !mine.has(f.id)).map((f) => f.id);
    const answered = new Set([...trashed, ...refused]);
    const rest = ids.filter((id) => !answered.has(id));
    // Beside `trashed`, never in it: the work after the answer is still going through that list.
    const before = rest.length ? (await listTrashForUser(principal, { ids: rest, limit: rest.length })).files.map((f) => f.id) : [];
    return NextResponse.json({ trashed: [...trashed, ...before], refused });
  } catch (e) {
    console.warn('[trash] delete failed:', e.message);
    return NextResponse.json({ error: 'Those files could not be moved to the trash. Try again in a moment.' }, { status: 500 });
  }
}
