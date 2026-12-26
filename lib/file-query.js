// lib/file-query.js — the file listing query, built as a pure function.
//
// This module returns SQL text and a parameter array. It touches no database
// and imports nothing, which is the point: the listing query carries the access
// rules, and access rules that can only be exercised against a live database
// do not get tested. Everything here is verifiable with plain assertions.
//
// The invariant it encodes — AUTHORIZE → FILTER → PRESIGN — now happens inside
// one query. The previous implementation loaded the entire table, filtered in
// JavaScript, applied ACLs in JavaScript, and only then sliced for pagination,
// which made every page load proportional to the size of the library rather
// than the size of the page.
//
// Pagination is keyset, not OFFSET. At 100k rows OFFSET has to walk and discard
// every row it skips, so the last page costs the most; a keyset cursor reads
// only the page it returns, whatever its depth.

/** The columns a listing returns. Kept explicit so `SELECT *` drift can't leak a column. */
export const FILE_COLUMNS = [
  'id', 'name', 'folder', 'kind', 'mime', 'size', 'url', 'storage', 'storage_key',
  'tags', 'notes', 'caption', 'visibility', 'thumbnail_url', 'thumbnail_key', 'filmstrip_key',
  'poster_key', 'thumb_sizes', 'thumb_status', 'metadata', 'created_by', 'created_at', 'updated_at',
  'deleted_at', 'trash_key', 'seq', 'version', 'content_hash',
  'review_status', 'open_comments', 'file_created_at', 'file_modified_at',
].join(', ');

// Sort keys → the column ordered on, plus its direction. `id` is always the
// tiebreaker: without a unique final term, rows sharing a sort value can appear
// on two consecutive pages or on neither.
//
// `nullAs` is for nullable columns. A keyset comparison against NULL is NULL,
// not true or false, so a page ending on a NULL-sized file used to yield an
// empty next page and the listing stopped there (and Postgres sorts NULLs
// first under DESC, so "Largest" put them on page one). Ordering and paging on
// coalesce(col, nullAs) instead treats a missing value as the lowest one:
// last under DESC, first under ASC, and consistent across pages either way.
// One expression per column, so a single index would serve both directions.
//
// `own` is the file's own date, where it has one (file_modified_at,
// file_created_at): ordered on ahead of the row's column, as the list shows
// it (lib/file-dates.js) — Modified is when the file itself last changed, not
// when its row did. The row's column is never NULL, so neither is the pair.
//
// Four dates, then, as a file manager has them. Created and Modified are the
// file's own; Added (`new`, the default) is when it came here; and activity is
// when anything about it last changed here — new contents, a rename, a tag —
// which is what the Recent view and the Activity popover show.
const SORTS = {
  new: { column: 'created_at', dir: 'DESC' },
  old: { column: 'created_at', dir: 'ASC' },
  name: { column: 'name', dir: 'ASC' },
  name_desc: { column: 'name', dir: 'DESC' },
  size: { column: 'size', dir: 'DESC', nullAs: -1 },
  small: { column: 'size', dir: 'ASC', nullAs: -1 },
  type: { column: 'mime', dir: 'ASC', nullAs: '' },
  type_desc: { column: 'mime', dir: 'DESC', nullAs: '' },
  modified: { column: 'updated_at', own: 'file_modified_at', dir: 'DESC' },
  modified_old: { column: 'updated_at', own: 'file_modified_at', dir: 'ASC' },
  created: { column: 'created_at', own: 'file_created_at', dir: 'DESC' },
  created_old: { column: 'created_at', own: 'file_created_at', dir: 'ASC' },
  activity: { column: 'updated_at', dir: 'DESC' },
  activity_old: { column: 'updated_at', dir: 'ASC' },
};

export const SORT_KEYS = Object.keys(SORTS);

export function sortSpec(sort) {
  return (Object.hasOwn(SORTS, sort) && SORTS[sort]) || SORTS.new;
}

/** The SQL a sort orders and pages on: the column, or its NULL-free form. */
function sortExpr({ column, nullAs, own }) {
  if (own) return `coalesce(f.${own}, f.${column})`;
  if (nullAs === undefined) return `f.${column}`;
  // A literal, not a parameter: it is a constant from the table above, and an
  // expression index can only match a query whose expression is literal.
  const lit = typeof nullAs === 'number' ? String(nullAs) : `'${String(nullAs).replace(/'/g, "''")}'`;
  return `coalesce(f.${column}, ${lit})`;
}

// Generated thumbnails, matched the way _isThumbArtifact does in JS: anything
// under a `_thumbs/` segment, plus the legacy `<rand>-thumb-<name>.<ext>` form
// that older bucket syncs ingested as standalone rows.
//
// Note the escaped underscore. LIKE treats `_` as a single-character wildcard,
// so `LIKE '_thumbs/%'` would also match `Xthumbs/...`. These are regexes, where
// `_` is literal, which sidesteps the trap entirely.
export const THUMB_ARTIFACT_RE = '(^|/)_thumbs/|(^|/)[^/]*-thumb-[^/]*\\.(jpe?g|png|webp)$';

// OS junk that should never surface as a file.
/** A literal for LIKE: backslash, `%` and `_` stand for themselves (backslash is Postgres's default escape). */
const likeLiteral = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);

export const SYSTEM_KEY_RE = '(^|/)(\\.DS_Store|\\.localized|Thumbs\\.db|desktop\\.ini|\\._[^/]*)$';

// A regex costs many times what a LIKE does, and on a scan of the whole
// library — the folder tree's, a count's — nearly every key matches neither
// of the two above. So each regex only runs for keys that match one of its
// hints first: LIKE patterns that every key the regex can match also matches.
// `_thumbs/` and `-thumb-` both contain "thumb"; an OS-junk name starts the
// key or follows a slash with a dot, or is Thumbs.db or desktop.ini. A hint
// may match more than its regex, which costs a regex call, but never less,
// which would let an artifact through — test/file-query.test.js holds them
// to that. Measured on the folder tree at 500k files: 981 ms without the
// hints, 258 ms with.
// Exported, with the two regexes, for the other queries that must agree with
// the listing on what is a file (lib/db.js PREVIEW_NOT_ARTIFACT).
export const THUMB_HINTS = ['%thumb%'];
export const SYSTEM_HINTS = ['%/.%', '.%', '%Thumbs.db', '%desktop.ini'];

/**
 * What is not a file at all: generated thumbnails and OS junk. Shared by the
 * listing and the delta, so a device is never handed a row the library hides.
 */
export function artifactClauses(push) {
  // The hint arm goes first: Postgres evaluates an OR's arms in order and
  // stops at the first true one, so a key no hint matches skips the regex.
  // NOT LIKE terms rather than LIKE ANY, which marks the drive clause.
  const unless = (hints, re) => {
    const none = hints.map((h) => `f.storage_key NOT LIKE ${push(h)}`).join(' AND ');
    return `(f.storage_key IS NULL OR (${none}) OR f.storage_key !~ ${push(re)})`;
  };
  return [
    unless(THUMB_HINTS, THUMB_ARTIFACT_RE),
    unless(SYSTEM_HINTS, SYSTEM_KEY_RE),
    // Legacy rows: a file whose key is some other row's thumbnail is a preview,
    // not a file. NOT EXISTS rather than NOT IN — `NOT IN` against a subquery
    // containing a single NULL evaluates to NULL for every row and silently
    // returns nothing.
    'NOT EXISTS (SELECT 1 FROM files t WHERE t.thumbnail_key = f.storage_key)',
  ];
}

/**
 * Who may see a row: the WHERE fragments for `principal`, none for an admin.
 * The one statement of the rule — the listing, its count and the delta all
 * build from it, so a sync client can never be shown a file the library
 * would refuse.
 */
export function accessClauses({ principal, push }) {
  const where = [];
  // Admins see everything; everyone else must satisfy one of four grants. This
  // is the rule that previously ran in JavaScript after the whole table was
  // loaded, which meant a LIMIT applied before it returned short pages.
  if (!principal?.isAdmin) {
    const email = String(principal?.email || '').toLowerCase();
    const roleId = principal?.roleId || null;
    const grants = Array.isArray(principal?.folderGrants) ? principal.folderGrants : [];

    const clauses = [
      `lower(coalesce(f.created_by, '')) = ${push(email)}`,   // owner
      `f.visibility = 'org'`,                                  // org-visible
      `EXISTS (SELECT 1 FROM file_acl a WHERE a.file_id = f.id
          AND ((a.scope = 'user' AND a.principal = ${push(email)})
            OR (a.scope = 'role' AND a.principal = ${push(roleId)})))`,
    ];

    // A grant on any ancestor folder allows the file. Rather than expanding
    // each file's ancestors, invert it: the file's folder either equals a
    // granted folder or sits beneath one. A grant on '' is the whole library.
    if (grants.length) {
      const g = push(grants);
      // starts_with, not LIKE: a grant is a folder NAME, and folder names
      // hold `_` and `%`, which LIKE reads as wildcards — a grant on
      // "Q1_2024" matching "Q1-2024/hr/…" is a file handed to someone who was
      // never given it.
      clauses.push(`EXISTS (SELECT 1 FROM unnest(${g}::text[]) AS gf
          WHERE gf = '' OR f.folder = gf OR starts_with(f.folder, gf || '/'))`);
    }

    where.push(`(${clauses.join(' OR ')})`);

    // Drives (lib/drive-access.js): a file inside one is for its members, on
    // top of everything above — a private file in a drive stays private to
    // its grantees. The LIKE patterns arrive ready-made on the principal
    // (buildPrincipal), so this module still imports nothing. A grant on the
    // file itself is the one way past the boundary: sharing a file is a
    // deliberate act.
    const all = Array.isArray(principal?.drivePatterns?.all) ? principal.drivePatterns.all : [];
    if (all.length) {
      const mine = Array.isArray(principal.drivePatterns.mine) ? principal.drivePatterns.mine : [];
      const key = `coalesce(f.storage_key, '')`;
      const allowed = [`NOT (${key} LIKE ANY(${push(all)}::text[]))`];
      if (mine.length) allowed.push(`${key} LIKE ANY(${push(mine)}::text[])`);
      allowed.push(`EXISTS (SELECT 1 FROM file_acl a WHERE a.file_id = f.id
          AND ((a.scope = 'user' AND a.principal = ${push(email)})
            OR (a.scope = 'role' AND a.principal = ${push(roleId)})))`);
      where.push(`(${allowed.join(' OR ')})`);
    }
  }

  return where;
}

/**
 * The drive half of the write rule (lib/db.js fileWriteDecision) as SQL: a
 * file inside a drive is changed only by the drive's editors and owners, or
 * by someone it was shared with to edit (file_acl, editor or owner). For a
 * query whose rows are worth having only if the caller may change them —
 * the proxy queue's offer, which a page of rows from a drive they only view
 * would otherwise fill, and which past its cap would never reach the rows
 * behind them.
 *
 * It narrows and never widens: accessClauses still decides what may be
 * seen, and modifiableFileIds still runs on whatever this lets through, for
 * the rest of the rule (a creator, folder and file grants outside every
 * drive). Nothing for an admin, and nothing for a principal whose write
 * patterns were not worked out (lib/authz.js principalFrom), so that
 * missing them never hides a row.
 */
export function driveWriteClauses({ principal, push }) {
  if (principal?.isAdmin) return [];
  const all = Array.isArray(principal?.drivePatterns?.all) ? principal.drivePatterns.all : [];
  const write = principal?.drivePatterns?.write;
  if (!all.length || !Array.isArray(write)) return [];
  const email = String(principal?.email || '').toLowerCase();
  const roleId = principal?.roleId || null;
  const key = `coalesce(f.storage_key, '')`;
  const allowed = [`NOT (${key} LIKE ANY(${push(all)}::text[]))`];
  if (write.length) allowed.push(`${key} LIKE ANY(${push(write)}::text[])`);
  allowed.push(`EXISTS (SELECT 1 FROM file_acl a WHERE a.file_id = f.id AND a.access IN ('editor', 'owner')
      AND ((a.scope = 'user' AND a.principal = ${push(email)})
        OR (a.scope = 'role' AND a.principal = ${push(roleId)})))`);
  return [`(${allowed.join(' OR ')})`];
}

/**
 * A collection's rules as one predicate on `f` (lib/collections.js).
 *
 * `collection` is { match: 'all'|'any', rules, drivePatterns }: rules as
 * normalizeCollection shapes them, and every drive's prefix as a LIKE
 * pattern (drive-access.js drivePatterns), which says which scope a file is
 * in. It narrows the listing and nothing else: the access clauses still
 * decide who sees what, so a collection can never show a file its viewer
 * could not open.
 *
 * Tags and metadata are inherited from folders. A tag or metadata rule holds
 * when the file's own value meets it, or the value of a folder row above it
 * (or the folder itself) in the file's own scope does: a drive's folder rows
 * (folders.filespace = its prefix) for a file under that prefix, the
 * library's ('') for a file under no drive's. Only rows that carry something
 * are read, which are few.
 */
export function collectionClause({ collection, push }) {
  const rules = Array.isArray(collection?.rules) ? collection.rules : [];
  if (!rules.length) return 'FALSE';
  const patterns = push(Array.isArray(collection.drivePatterns) ? collection.drivePatterns : []);

  // The values of a JSON field as a list, whether stored as one string, a
  // number or a list of them.
  const listOf = (x) => `(CASE jsonb_typeof(${x}) WHEN 'array' THEN ${x}
      WHEN 'string' THEN jsonb_build_array(${x}) WHEN 'number' THEN jsonb_build_array(${x} #>> '{}')
      ELSE '[]'::jsonb END)`;
  const valuesMeet = (x, op, values) => {
    const each = (cond) => `EXISTS (SELECT 1 FROM jsonb_array_elements_text(${listOf(x)}) e WHERE ${cond})`;
    if (op === 'set') return each(`btrim(e) <> ''`);
    if (op === 'before' || op === 'after') {
      return each(`left(e, 10) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND left(e, 10) ${op === 'before' ? '<' : '>'} ${push(values[0])}`);
    }
    return each(`lower(btrim(e)) = ANY(${push(values.map((v) => String(v).toLowerCase()))}::text[])`);
  };
  // A file's own tags, through the GIN index (containment) where it can.
  const ownTags = (op, values) => (op === 'set'
    ? `jsonb_array_length(COALESCE(f.tags, '[]'::jsonb)) > 0`
    : `(${values.map((t) => `f.tags @> ${push(JSON.stringify([String(t).toLowerCase()]))}::text::jsonb`).join(' OR ')})`);
  const fromFolders = (cond) => `EXISTS (SELECT 1 FROM folders d
      WHERE (d.tags <> '[]'::jsonb OR d.metadata <> '{}'::jsonb)
        AND (f.folder = d.name OR starts_with(f.folder, d.name || '/'))
        AND (CASE WHEN COALESCE(d.filespace, '') = ''
          THEN NOT (COALESCE(f.storage_key, '') LIKE ANY(${patterns}::text[]))
          ELSE starts_with(COALESCE(f.storage_key, ''), d.filespace || '/') END)
        AND ${cond})`;

  const positive = (rule, op) => {
    if (rule.field === 'tag') {
      return `(${ownTags(op, rule.values)} OR ${fromFolders(valuesMeet('d.tags', op, rule.values))})`;
    }
    const key = push(rule.field.slice(5));
    return `(${valuesMeet(`f.metadata -> ${key}`, op, rule.values)} OR ${fromFolders(valuesMeet(`d.metadata -> ${key}`, op, rule.values))})`;
  };
  const one = (rule) => {
    if (rule.field === 'kind') {
      const k = `COALESCE(f.kind, 'other') = ANY(${push(rule.values)}::text[])`;
      return rule.op === 'none' ? `NOT (${k})` : k;
    }
    if (rule.op === 'none') return `NOT ${positive(rule, 'any')}`;
    if (rule.op === 'unset') return `NOT ${positive(rule, 'set')}`;
    return positive(rule, rule.op);
  };
  return `(${rules.map(one).join(collection.match === 'any' ? '\n    OR ' : '\n    AND ')})`;
}

/**
 * Build the WHERE fragments shared by the listing and its count.
 *
 * `push` appends a parameter and returns its `$n` placeholder, so callers never
 * hand-number placeholders — the single most common way to build a query that
 * reads correctly and binds the wrong values.
 */
function buildFilters({ opts, principal, push }) {
  const where = [];

  // ── Trash ────────────────────────────────────────────────────────────────
  // Soft-deleted rows are hidden everywhere except an explicit trash view.
  where.push(opts.trashed ? 'f.deleted_at IS NOT NULL' : 'f.deleted_at IS NULL');

  // ── Artifacts ────────────────────────────────────────────────────────────
  where.push(...artifactClauses(push));

  // ── Filespace scope ──────────────────────────────────────────────────────
  // A filespace is a bucket prefix. Match the prefix itself or anything under
  // it, never a sibling that merely shares a leading substring.
  if (opts.storagePrefix != null) {
    const sp = String(opts.storagePrefix).replace(/^\/+|\/+$/g, '');
    if (sp) {
      const p = push(sp);
      where.push(`(f.storage_key = ${p} OR f.storage_key LIKE ${push(likeLiteral(sp) + '/%')})`);
    }
  }

  // Any of several drives (drivePatterns). None matches nothing, never everything.
  if (opts.inDrives) where.push(`f.storage_key LIKE ANY(${push(opts.inDrives)}::text[])`);

  // ── Folder ───────────────────────────────────────────────────────────────
  if (opts.folderPrefix !== undefined && opts.folderPrefix !== null) {
    const prefix = String(opts.folderPrefix);
    if (prefix === '') {
      // Root prefix means every folder — no predicate.
    } else {
      where.push(`(f.folder = ${push(prefix)} OR f.folder LIKE ${push(likeLiteral(prefix) + '/%')})`);
    }
  } else if (opts.folder !== undefined && opts.folder !== null) {
    where.push(`f.folder = ${push(String(opts.folder))}`);
  }

  // ── Kind ─────────────────────────────────────────────────────────────────
  const kinds = opts.kind ? (Array.isArray(opts.kind) ? opts.kind : [opts.kind]).filter(Boolean) : [];
  if (kinds.length) where.push(`f.kind = ANY(${push(kinds)})`);

  // ── Has a picture ────────────────────────────────────────────────────────
  // Only rows with a thumbnail of their own: what a folder's preview is made
  // of (lib/file-listing.js folderPreviews). Not by kind — web uploads were
  // long stored as 'other' — but by having something to show.
  if (opts.pictured) where.push('(f.thumbnail_key IS NOT NULL OR f.thumbnail_url IS NOT NULL)');

  // ── Tags ─────────────────────────────────────────────────────────────────
  // Containment (`@>`), not the key-existence operators (`?|` / `?&`). The GIN
  // index on tags uses jsonb_path_ops, which is smaller and faster than the
  // default opclass but supports ONLY containment — `?&` would compile fine and
  // then seq-scan the whole table.
  //
  // Tags are normalized to lowercase on write (see createFile), so comparing
  // lowercased input here preserves the case-insensitive matching the previous
  // JavaScript filter had.
  //
  // `::text::jsonb`, not `::jsonb`: told the parameter is jsonb, the driver
  // JSON-encodes the already-encoded list again, and the containment then
  // asks whether the tags hold one long string — which they never do.
  const tags = Array.isArray(opts.tags)
    ? [...new Set(opts.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))]
    : [];
  if (tags.length) {
    if (opts.tagMode === 'any') {
      // OR of single-element containments: each one is still an index lookup.
      where.push(`(${tags.map((t) => `f.tags @> ${push(JSON.stringify([t]))}::text::jsonb`).join(' OR ')})`);
    } else {
      where.push(`f.tags @> ${push(JSON.stringify(tags))}::text::jsonb`);
    }
  }

  // ── Date range ───────────────────────────────────────────────────────────
  if (opts.createdAfter) where.push(`f.created_at >= ${push(Number(opts.createdAfter))}`);
  if (opts.createdBefore) where.push(`f.created_at <= ${push(Number(opts.createdBefore))}`);

  // ── Search ───────────────────────────────────────────────────────────────
  // Full text over the generated tsvector, OR a substring match on the name.
  // Both are needed: full text is stemmed and token-based, so it will not match
  // a partial word, and people search filenames by fragment constantly.
  if (opts.q) {
    const q = String(opts.q).trim();
    if (q) {
      where.push(
        `(f.search_tsv @@ websearch_to_tsquery('english', ${push(q)}) OR f.name ILIKE ${push('%' + q + '%')})`
      );
    }
  }

  // ── Collection ───────────────────────────────────────────────────────────
  // Its rules narrow the listing; the access clauses below still decide.
  if (opts.collection) where.push(collectionClause({ collection: opts.collection, push }));

  // ── Access ───────────────────────────────────────────────────────────────
  where.push(...accessClauses({ principal, push }));

  return where;
}

/**
 * Build the listing query.
 *
 * `opts.cursor` is `{ value, id }` from the previous page's last row — the
 * sort column's value and that row's id.
 *
 * Returns { text, params, countText, countParams }. The count is a separate
 * statement on purpose: a window-function count over a keyset page cannot see
 * past the LIMIT, and running it only when the caller wants a total keeps it
 * off the common path.
 */
export function buildFileQuery({ opts = {}, principal = {} } = {}) {
  const params = [];
  const push = (v) => `$${params.push(v)}`;

  const where = buildFilters({ opts, principal, push });

  const spec = sortSpec(opts.sort);
  const { column, dir } = spec;
  const expr = sortExpr(spec);

  // Keyset predicate. For DESC the next page is strictly "less than" the
  // cursor; for ASC, greater. Comparing the row-value `(col, id)` rather than
  // two chained conditions keeps it index-friendly and correct on ties.
  if (opts.cursor && opts.cursor.id != null) {
    const op = dir === 'DESC' ? '<' : '>';
    const value = opts.cursor.value ?? spec.nullAs ?? null;
    where.push(`(${expr}, f.id) ${op} (${push(value)}, ${push(opts.cursor.id)})`);
  }

  // Invalid input falls back to the default rather than being clamped into
  // range. Clamping a negative to 1 would return a single row, which a paging
  // client reads as "end of data" — a silent truncation is far worse than
  // ignoring a nonsense parameter.
  const requested = Number(opts.limit);
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 500) : 100;

  const whereSql = where.length ? `WHERE ${where.join('\n  AND ')}` : '';
  const text = `SELECT ${FILE_COLUMNS.split(', ').map((c) => `f.${c}`).join(', ')}
FROM files f
${whereSql}
ORDER BY ${expr} ${dir}, f.id ${dir}
LIMIT ${push(limit)}`;

  // The count reuses the same filters, minus the keyset predicate — a total
  // that shrank as you paged would be worse than no total at all. It sums
  // the same rows' sizes as it goes: what the caller could add up by paging
  // through the listing, without the pages (the iPhone's Home, per drive).
  const countParams = [];
  const countPush = (v) => `$${countParams.push(v)}`;
  const countWhere = buildFilters({ opts, principal, push: countPush });
  const countText = `SELECT count(*)::int AS n, COALESCE(sum(f.size), 0)::bigint AS bytes FROM files f
${countWhere.length ? `WHERE ${countWhere.join('\n  AND ')}` : ''}`;

  return { text, params, countText, countParams, limit, sort: spec };
}

/**
 * The folders holding files the principal may see, and how many each holds
 * directly — what the sidebar tree is built from.
 *
 * The listing's own WHERE, drive boundary included, grouped by folder instead
 * of paged: the tree can then only show a folder the listing would open onto,
 * and it shows every such folder. It used to be derived from one default page
 * of the listing, which kept only the folders of the 100 newest files. One row
 * per folder keeps the answer the size of the tree, but getting it reads every
 * live row in scope — who may see a file is decided row by row — and the files
 * page waits for it. The artifact hints above are what keep that affordable.
 *
 * Returns { text, params }. Sort, cursor and limit are ignored — they are the
 * listing's paging, and the tree has none.
 */
export function buildFolderCountQuery({ opts = {}, principal = {} } = {}) {
  const params = [];
  const push = (v) => `$${params.push(v)}`;
  const where = buildFilters({ opts, principal, push });
  const text = `SELECT f.folder, count(*)::int AS n
FROM files f
${where.length ? `WHERE ${where.join('\n  AND ')}` : ''}
GROUP BY f.folder`;
  return { text, params };
}

/**
 * The newest `per` pictures of each of `folders`, the folder and everything
 * beneath it (lib/file-listing.js folderPreviews), in one statement. Each arm
 * is the listing's own WHERE (buildFilters), access and drive boundary
 * included; `asked` is the folder's place in the list.
 */
export function buildFolderPicturesQuery({ folders = [], per = 4, storagePrefix, principal = {} } = {}) {
  const params = [];
  const push = (v) => `$${params.push(v)}`;
  const columns = FILE_COLUMNS.split(', ').map((c) => `f.${c}`).join(', ');
  const arms = folders.map((folder, i) => {
    const opts = { folderPrefix: String(folder ?? ''), pictured: true, storagePrefix };
    return `(SELECT ${i}::int AS asked, ${columns}
FROM files f
WHERE ${buildFilters({ opts, principal, push }).join('\n  AND ')}
ORDER BY f.created_at DESC, f.id DESC
LIMIT ${push(per)})`;
  });
  // Wrapped, or a single folder is one SELECT with two ORDER BYs: a syntax error.
  return { text: `SELECT * FROM (\n${arms.join('\nUNION ALL\n')}\n) pictures\nORDER BY asked, created_at DESC, id DESC`, params };
}

/**
 * The cursor for the page after `rows`. Null when the page was not full, which
 * is how a caller knows it has reached the end without a second query.
 */
export function nextCursor(rows, { column, nullAs, own }, limit) {
  if (!Array.isArray(rows) || rows.length < limit) return null;
  const last = rows[rows.length - 1];
  if (!last) return null;
  return { value: (own ? last[own] : null) ?? last[column] ?? nullAs ?? null, id: last.id };
}

/** Encode a cursor for a URL. Opaque by design — its shape is not an API. */
export function encodeCursor(cursor) {
  if (!cursor) return null;
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeCursor(encoded) {
  if (!encoded) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(encoded), 'base64url').toString('utf8'));
    if (parsed && typeof parsed === 'object' && parsed.id != null) return parsed;
  } catch {
    // A malformed cursor means the first page, not an error. Cursors travel in
    // URLs and get truncated by things outside our control.
  }
  return null;
}

/**
 * One page of the change feed a sync client enumerates against
 * (/api/files/delta): every row written since `cursor`, in `seq` order, each
 * marked with whether this principal may see it in this scope.
 *
 * The page is read over ALL rows, not only the visible ones, and that is
 * deliberate. A row that stops being visible — moved to a drive you are not
 * in, unshared, trashed — changes like any other, and the device holding a
 * copy has to be told to drop it. So a row that is not `shown` goes back as a
 * bare deletion, its id and nothing else: the caller never learns a name, a
 * folder or a key it could not have listed. Filtering in the WHERE instead
 * would silently leave those copies on the device for ever.
 *
 * `scope`:
 *   { drivePattern }     one drive — keys under its prefix (a LIKE pattern,
 *                        escaped, as drivePatterns makes them)
 *   { libraryPatterns }  the library — keys under none of these drives
 *   {}                   everything the principal may see
 */
export function buildDeltaQuery({ cursor = 0, limit = 500, principal = {}, scope = {} } = {}) {
  const params = [];
  const push = (v) => `$${params.push(v)}`;

  const shown = ['f.deleted_at IS NULL', ...artifactClauses(push)];
  const key = `coalesce(f.storage_key, '')`;
  if (scope.drivePattern) {
    shown.push(`${key} LIKE ${push(String(scope.drivePattern))}`);
  } else if (Array.isArray(scope.libraryPatterns) && scope.libraryPatterns.length) {
    shown.push(`NOT (${key} LIKE ANY(${push(scope.libraryPatterns)}::text[]))`);
  }
  shown.push(...accessClauses({ principal, push }));

  const requested = Number(limit);
  const n = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 1000) : 500;
  const from = Math.max(0, Number(cursor) || 0);

  // coalesce: a NULL anywhere in the rule (a NULL visibility, say) must read
  // as "not shown", exactly as it excludes the row from a listing.
  const text = `SELECT ${FILE_COLUMNS.split(', ').map((c) => `f.${c}`).join(', ')},
  coalesce((${shown.join('\n    AND ')}), false) AS shown
FROM files f
WHERE f.seq > ${push(from)}
ORDER BY f.seq ASC
LIMIT ${push(n)}`;

  return { text, params, limit: n, cursor: from };
}

/**
 * A page of jobs a Mac could take from one of the worker queues
 * (`transcripts`, `proxies`): queued, or working on a lease that has run out,
 * on a file that is not in the trash — oldest request first — and only files
 * this principal may SEE, by the listing's own rule (accessClauses, drives
 * included). Whether they may also CHANGE each one is modifiableFileIds'
 * question, asked of the page by the caller: the same two steps as every other
 * write path, so a Mac is never offered a job the claim would refuse.
 *
 * Keyset-paged on (requested_at, file_id), for when a page of jobs someone
 * may see but not change has to be read past. `after` is the last row's
 * { requestedAt (ISO), fileId }.
 *
 * `table` is not interpolated from a request — the two callers below name it as
 * a literal, and anything else throws rather than reaching the query text.
 */
const QUEUE_TABLES = new Set(['transcripts', 'proxies']);

export function buildJobQueueQuery({ table, principal = {}, limit = 100, after = null, select = [] } = {}) {
  if (!QUEUE_TABLES.has(table)) throw new Error(`buildJobQueueQuery: unknown queue table ${table}`);
  const params = [];
  const push = (v) => `$${params.push(v)}`;
  const at = `coalesce(j.requested_at, '-infinity'::timestamptz)`;
  const where = [
    `(j.status = 'queued' OR (j.status = 'working' AND (j.lease_until IS NULL OR j.lease_until < now())))`,
    'f.deleted_at IS NULL',
    ...accessClauses({ principal, push }),
  ];
  if (after && after.fileId != null) {
    where.push(`(${at}, j.file_id) > (coalesce(${push(after.requestedAt ?? null)}::timestamptz, '-infinity'::timestamptz), ${push(String(after.fileId))}::text)`);
  }
  const requested = Number(limit);
  const n = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 500) : 100;
  const extra = select.length ? `,\n  ${select.join(',\n  ')}` : '';
  const text = `SELECT ${FILE_COLUMNS.split(', ').map((c) => `f.${c}`).join(', ')},
  j.requested_at AS job_requested_at${extra}
FROM ${table} j
JOIN files f ON f.id = j.file_id
WHERE ${where.join('\n  AND ')}
ORDER BY ${at} ASC, j.file_id ASC
LIMIT ${push(n)}`;
  return { text, params, limit: n };
}

/** Transcription jobs, with the language the request asked for. */
export const buildTranscriptQueueQuery = (opts = {}) =>
  buildJobQueueQuery({ ...opts, table: 'transcripts', select: ['j.language AS transcript_language'] });

/** Proxy jobs. Nothing extra: the rendition is chosen from the file's own metadata. */
export const buildProxyQueueQuery = (opts = {}) =>
  buildJobQueueQuery({ ...opts, table: 'proxies' });

// A row that lib/media.js effectiveKind reads as video: 'video', or an
// unclassified row whose type or name says video and not image (fileKind's
// own order and extensions). The caller checks shouldProxy on what comes back.
const VIDEO_ROW = `(f.kind = 'video' OR (
    coalesce(nullif(f.kind, ''), 'other') = 'other'
    AND NOT (lower(coalesce(f.mime, '')) LIKE 'image/%' OR lower(coalesce(f.name, '')) ~ '[.](png|jpe?g|webp|gif|svg|avif|heic|heif|tiff?)$')
    AND (lower(coalesce(f.mime, '')) LIKE 'video/%' OR lower(coalesce(f.name, '')) ~ '[.](mp4|webm|mov|m4v|ogv)$')
  ))`;

/**
 * Large videos with no proxy job at all — none asked for, none made, none
 * failed — newest first, of those this principal may SEE (accessClauses,
 * drives included). What the proxy queue offers once nothing asked for is
 * waiting (lib/db.js listProxyJobs): every large video is meant to have a
 * streamable version, and these came before one was asked for at upload, or
 * some way that did not ask. Nothing is written here; the Mac that claims one
 * makes its job (lib/db.js queueProxyIfMissing).
 *
 * With `playable` — the codecs every browser plays (lib/proxies.js
 * EVERY_BROWSER_CODECS) — a smaller video is one too when its probed codec
 * (metadata.videoCodec) is not one of them, or is 10-bit, not 4:2:0, or HDR:
 * lib/proxies.js playsInEveryBrowser, in SQL. A row with no codec has only
 * its size, as in shouldProxy.
 *
 * Only rows in drives the principal may change things in (driveWriteClauses):
 * the offer is of work the caller's Mac could take, and the write rule's
 * drive half in the query keeps a viewer's drive from filling every page.
 *
 * Keyset-paged on (created_at, id), newest first. `after` is the last row's
 * { createdAt, id }.
 */
export function buildProxyCandidateQuery({ principal = {}, minBytes, playable = null, limit = 100, after = null } = {}) {
  const min = Number(minBytes);
  if (!Number.isFinite(min) || min <= 0) throw new Error('buildProxyCandidateQuery: minBytes is required');
  const params = [];
  const push = (v) => `$${params.push(v)}`;
  const big = `f.size >= ${push(min)}`;
  const codecs = Array.isArray(playable) ? playable.filter((c) => typeof c === 'string' && c) : [];
  // jsonb's own comparisons, so a value of the wrong type is unequal rather
  // than a cast that fails the whole query: codecFacts only ever writes a
  // number, a boolean and one of four strings.
  const unplayable = codecs.length ? `(jsonb_typeof(f.metadata -> 'videoCodec' -> 'fourcc') = 'string' AND (
      (f.metadata -> 'videoCodec' ->> 'fourcc') <> ALL(${push(codecs)}::text[])
      OR (f.metadata -> 'videoCodec' -> 'bitDepth') > '8'::jsonb
      OR coalesce(f.metadata -> 'videoCodec' ->> 'chroma', '4:2:0') <> '4:2:0'
      OR (f.metadata -> 'videoCodec' -> 'hdr') = 'true'::jsonb
    ))` : null;
  const where = [
    'f.deleted_at IS NULL',
    `f.storage = 's3'`,
    unplayable ? `(${big} OR ${unplayable})` : big,
    VIDEO_ROW,
    'NOT EXISTS (SELECT 1 FROM proxies j WHERE j.file_id = f.id)',
    ...accessClauses({ principal, push }),
    ...driveWriteClauses({ principal, push }),
  ];
  if (after && after.id != null) {
    where.push(`(f.created_at, f.id) < (${push(Number(after.createdAt) || 0)}::bigint, ${push(String(after.id))}::text)`);
  }
  const requested = Number(limit);
  const n = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 500) : 100;
  const text = `SELECT ${FILE_COLUMNS.split(', ').map((c) => `f.${c}`).join(', ')}
FROM files f
WHERE ${where.join('\n  AND ')}
ORDER BY f.created_at DESC, f.id DESC
LIMIT ${push(n)}`;
  return { text, params, limit: n };
}

/**
 * The cursor and `done` a feed page answers with, given where it started
 * (`from`), how far its rows go (`next`), whether a side filled its page,
 * and the settled horizon (lib/db.js changeHorizon).
 *
 * The cursor never passes the horizon, and never goes back. When the
 * horizon holds it short of the page, the page is the last for now: a
 * device asking again at once would be sent the same rows, so it waits for
 * its next pass, by which time the horizon has moved. An unknown horizon
 * (undefined: the marks could not be read) leaves the page's own cursor.
 */
export function settleFeedCursor({ from = 0, next = from, full = false, horizon } = {}) {
  if (horizon === undefined || horizon === null || !Number.isFinite(Number(horizon))) {
    return { cursor: next, done: !full };
  }
  const cursor = Math.max(from, Math.min(next, Number(horizon)));
  return { cursor, done: !full || cursor < next };
}

/**
 * Which of `ids` `principal` may see, by the listing's own rule
 * (accessClauses, drives included): what a folder-wide change checks so it
 * never reaches a file its caller was not shown.
 */
export function buildVisibleIdsQuery({ ids = [], principal = {} } = {}) {
  const params = [];
  const push = (v) => `$${params.push(v)}`;
  const where = [`f.id = ANY(${push(ids.map(String))}::text[])`, ...accessClauses({ principal, push })];
  return { text: `SELECT f.id FROM files f WHERE ${where.join('\n  AND ')}`, params };
}

/**
 * A page of the trash as `principal` may have it: rows they could SEE were
 * they live (accessClauses, drives included — a trashed row keeps the key
 * that says which drive it was in) and, inside a drive, could CHANGE
 * (driveWriteClauses), newest deletion first. The rest of the write rule
 * (a creator, folder and file grants outside every drive) is
 * modifiableFileIds', asked of the page by the caller with the delete
 * capability: you may restore what you could have deleted.
 *
 * Keyset-paged on (deleted_at, id). `before` is the last row's
 * { deletedAt, id } from the previous page. `ids`, when given, narrows to
 * those rows — what a restore checks its ids through, so it can only act on
 * a row this same query would list.
 */
export function buildTrashQuery({ principal = {}, before = null, ids = null, limit = 50 } = {}) {
  const params = [];
  const push = (v) => `$${params.push(v)}`;

  const where = ['f.deleted_at IS NOT NULL', ...artifactClauses(push)];
  if (Array.isArray(ids)) where.push(`f.id = ANY(${push(ids.map(String))}::text[])`);
  if (before && before.deletedAt != null && before.id != null) {
    where.push(`(f.deleted_at, f.id) < (${push(Number(before.deletedAt))}::bigint, ${push(String(before.id))}::text)`);
  }
  where.push(...accessClauses({ principal, push }));
  where.push(...driveWriteClauses({ principal, push }));

  const requested = Number(limit);
  const n = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 500) : 50;
  const text = `SELECT ${FILE_COLUMNS.split(', ').map((c) => `f.${c}`).join(', ')}, f.deleted_by
FROM files f
WHERE ${where.join('\n  AND ')}
ORDER BY f.deleted_at DESC, f.id DESC
LIMIT ${push(n)}`;
  return { text, params, limit: n };
}
