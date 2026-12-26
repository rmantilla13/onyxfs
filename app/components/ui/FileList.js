'use client';

import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Thumb, fmtSize } from './FileCard';
import { When, localDay, useHydrated } from './FieldValue';
import { rowWindow } from '@/lib/virtual-rows';
import { listHits, overlaps } from '@/lib/marquee';
import { LIST_COLUMNS, columnOf, nextSortFor, columnTemplate, fitColumns } from '@/lib/list-columns';
import { deriveAuto } from '@/lib/dam';
import { whenCreated, whenModified } from '@/lib/file-dates';
import { fileFormat, fmtDuration } from '@/lib/media';
import { fileKey } from '@/lib/selection';
import { rowsPerViewport } from '@/lib/nav-geometry';
import { createEditIntent } from '@/lib/edit-intent';
import Icon from '@/app/components/ui/Icon';
import { measureStill } from '@/app/components/ui/ContextMenu';

/**
 * The library as a list: one row per file, a Name column, and whichever
 * other columns the viewer picked (lib/list-columns.js) — facts about the
 * file, tags, and the workspace's metadata fields. The same collection as
 * FileGrid with the same rules, so the two stay interchangeable — a click
 * selects (⌘ toggles, ⇧ extends), a double-click, Return or ⌘↓ opens, ↑ ↓
 * move the selection, Space looks (app/files/useSelectionModel.js, through
 * `handlers`).
 *
 * Tags and metadata cells are editable in place for someone who may write,
 * the way Finder renames: a click on a cell selects its row like a click
 * anywhere else on it, and a second, slow click on a row that was already
 * selected edits the cell (lib/edit-intent.js) — a double-click opens the
 * file instead. Return or F2 on a cell edits it too. Enter or clicking away
 * saves, Escape cancels. `onEdit(file, column, value)` does the saving.
 *
 * Rows carry data-file-id, so the page's context menu and drag-to-folder
 * work on them exactly as on cards.
 *
 * Virtualized the way the grid is: the page is the scroller, only the rows
 * near the viewport are mounted, and the row height is read back from the
 * stylesheet rather than assumed.
 *
 * Sorting is the server's (see lib/list-columns.js); a header click asks the
 * page for a new sort and the listing reloads in that order. Columns the
 * server cannot order by have a plain label instead of a button.
 *
 * Which columns there are is the view's metadata fields, chosen in the
 * Display popover (app/files/DisplayPopover.js); chosen ones that do not fit
 * the width wait at the end, and the header's last slot says how many.
 *
 * `before` renders between the header and the files — the page puts the open
 * folder's subfolders there. As a function it is handed the columns on
 * screen, so its rows can line up with them.
 */
const OVERSCAN_ROWS = 8;
const NAME = LIST_COLUMNS[0];
// Read from the right, header and cells alike (globals.css .filelist-num).
const NUMERIC = new Set(['size', 'duration', 'dimensions']);

// A phone gets a smaller thumbnail, a narrower name and tighter gaps (the
// stylesheet's phone breakpoint), so its columns are fitted with those.
const NARROW_QUERY = '(max-width: 720px)';
const NARROW_LAYOUT = { thumb: 40, nameMin: 120, gap: 8 };
// The slot at the end of the row, and its width when it has to say how many
// chosen columns are waiting for room.
const TRAILING = 8;
const TRAILING_WITH_COUNT = 36;

// Dates in the viewer's own zone once hydrated, UTC before (./FieldValue.js).
const dateFmt = typeof Intl !== 'undefined'
  ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })
  : null;

function useNarrow() {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(NARROW_QUERY);
    const sync = () => setNarrow(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);
  return narrow;
}

function SortButton({ col, sort, onSort }) {
  const active = columnOf(sort);
  const on = active?.key === col.key;
  const dir = on ? active.dir : null;
  const next = nextSortFor(col.key, sort) === col.asc ? 'ascending' : 'descending';
  return (
    <button
      type="button"
      className={`filelist-sort${on ? ' active' : ''}${NUMERIC.has(col.key) ? ' filelist-num' : ''}`}
      aria-pressed={on}
      aria-label={`${col.label}${on ? `, sorted ${dir === 'asc' ? 'ascending' : 'descending'}` : ''}. Sort ${next}.`}
      onClick={() => onSort?.(nextSortFor(col.key, sort))}
    >
      <span className="truncate">{col.label}</span>
      <span className="filelist-arrow" aria-hidden>{on && <Icon name={dir === 'asc' ? 'arrow-up' : 'arrow-down'} size={12} />}</span>
    </button>
  );
}

export function FileListHeader({ sort, onSort, columns = [], waiting = [] }) {
  return (
    <div className="filelist-head filelist-cols">
      <span aria-hidden />
      <SortButton col={NAME} sort={sort} onSort={onSort} />
      {columns.map((c) => (c.asc
        ? <SortButton key={c.key} col={c} sort={sort} onSort={onSort} />
        : <span key={c.key} className={`filelist-label truncate${NUMERIC.has(c.key) ? ' filelist-num' : ''}`} title={c.label}>{c.label}</span>))}
      <span className="filelist-colpick">
        {waiting.length > 0 && (
          <span
            className="colpick-count"
            title={`${waiting.map((c) => c.label).join(', ')}: no room at this width`}
            aria-label={`${waiting.length} more field${waiting.length === 1 ? '' : 's'} do not fit at this width`}
          >
            +{waiting.length}
          </span>
        )}
      </span>
    </div>
  );
}

function FileList({
  files,
  selected,
  handlers,
  badgesFor,
  labelFor,
  emptyState,
  label = 'Files',
  onMissingThumb,
  pending = false,
  navRef,
  sort,
  onSort,
  before = null,
  columns = [],
  canEdit = false,
  onEdit,
  suggestionsFor,
  onOpenFolder,
  usageRights = false,
  marqueeRef,
}) {
  const outer = useRef(null);
  const ref = useRef(null);
  const pendingFocus = useRef(null);
  const [active, setActive] = useState(0);
  const [pitch, setPitch] = useState(0);
  const [range, setRange] = useState({ start: 0, end: 0 });
  // The one cell being edited, as `${fileId}\0${columnKey}`: opening another
  // closes this one, and its row stops being draggable, which would
  // otherwise turn a text selection in the field into a file drag.
  const [editing, setEditing] = useState(null);
  const narrow = useNarrow();
  // The slow second click that edits a cell (lib/edit-intent.js), one per list.
  const intent = useMemo(() => createEditIntent(), []);
  useEffect(() => () => intent.cancel(), [intent]);
  // What every cell needs from the list, as one object that only changes
  // when one of these does — so a memoized row is not re-rendered for it.
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const soleSelected = useCallback((id) => selectedRef.current?.size === 1 && selectedRef.current.has(id), []);
  const ctx = useMemo(() => ({
    labelFor, canEdit, onEdit, suggestionsFor, onOpenFolder, usageRights, setEditing, intent, soleSelected,
  }), [labelFor, canEdit, onEdit, suggestionsFor, onOpenFolder, usageRights, intent, soleSelected]);

  // The list's own width, so the columns can be fitted to it (fitColumns in
  // lib/list-columns.js). A callback ref, because the element comes and goes
  // with the loading and empty states; set during commit, before paint. React
  // calls it with null on unmount, which is the one place to disconnect — an
  // effect cleanup would also run in Strict Mode's rehearsal unmount and
  // leave the list measuring nothing from then on.
  const [width, setWidth] = useState(0);
  const resize = useRef(null);
  const measureWidth = useCallback((el) => {
    resize.current?.disconnect();
    resize.current = null;
    if (!el) return;
    setWidth(el.clientWidth);
    resize.current = new ResizeObserver(() => setWidth(el.clientWidth));
    resize.current.observe(el);
  }, []);

  // The same array until the columns or the width change: every memoized row
  // (and the folder rows, through `before`) takes `shown` as a prop.
  const today = new Date().toDateString();
  const { shown, waiting, style } = useMemo(() => {
    const layout = narrow ? NARROW_LAYOUT : {};
    let trailing = TRAILING;
    let fit = fitColumns(columns, width, { ...layout, trailing });
    if (fit.length < columns.length) {
      trailing = TRAILING_WITH_COUNT;
      fit = fitColumns(columns, width, { ...layout, trailing });
    }
    return { shown: fit, waiting: columns.slice(fit.length), style: { '--filelist-cols': columnTemplate(fit, { ...layout, trailing }) } };
    // `today` is not read: the rows say Today and Yesterday as they are drawn
    // (FieldValue), so a new day draws them all again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columns, width, narrow, today]);

  useEffect(() => {
    setActive((i) => Math.min(Math.max(0, i), Math.max(0, files.length - 1)));
  }, [files.length]);

  // One row's height, from the first mounted row. Every row is the same
  // height by construction (one line, fixed thumbnail), which is what makes a
  // fixed pitch safe.
  const measure = useCallback(() => {
    const row = ref.current?.firstElementChild;
    const h = row ? row.getBoundingClientRect().height : 44;
    setPitch((p) => (Math.abs(p - h) < 0.5 ? p : Math.max(1, h)));
  }, []);

  const updateRange = useCallback(() => {
    const el = outer.current;
    if (!el || !pitch) return;
    const { start, end } = rowWindow({
      top: el.getBoundingClientRect().top,
      viewport: window.innerHeight,
      pitch,
      rowCount: files.length,
      overscan: OVERSCAN_ROWS,
    });
    setRange((r) => (r.start === start && r.end === end ? r : { start, end }));
  }, [pitch, files.length]);

  useLayoutEffect(() => { measure(); }, [measure, files.length]);
  useLayoutEffect(() => { updateRange(); }, [updateRange]);

  useEffect(() => {
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; updateRange(); });
    };
    const ro = new ResizeObserver(() => { measure(); onScroll(); });
    if (outer.current) ro.observe(outer.current);
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, [measure, updateRange]);

  const filesRef = useRef(files);
  filesRef.current = files;
  const cellAt = (i) => {
    const f = filesRef.current[i];
    return f && ref.current ? ref.current.querySelector(`[data-file-id="${CSS.escape(String(f.id))}"]`) : null;
  };

  useEffect(() => {
    const p = pendingFocus.current;
    if (p == null) return;
    const el = cellAt(p.i);
    if (!el) return;
    pendingFocus.current = null;
    el.focus({ preventScroll: true });
    if (p.scroll) el.scrollIntoView({ block: 'nearest' });
  });

  const focusRow = useCallback((i, { scroll = true } = {}) => {
    const n = filesRef.current.length;
    if (!n) return;
    const next = Math.min(Math.max(0, i), n - 1);
    setActive(next);
    pendingFocus.current = { i: next, scroll };
    const el = cellAt(next);
    if (el) {
      pendingFocus.current = null;
      el.focus({ preventScroll: true });
      if (scroll) el.scrollIntoView({ block: 'nearest' });
    } else if (outer.current && pitch) {
      const top = outer.current.getBoundingClientRect().top + window.scrollY + next * pitch;
      const bottom = top + pitch;
      if (top < window.scrollY + 64) window.scrollTo(0, Math.max(0, top - 64));
      else if (bottom > window.scrollY + window.innerHeight) window.scrollTo(0, bottom - window.innerHeight);
    }
  }, [pitch]);

  if (navRef) {
    navRef.current.files = {
      cols: 1,
      rowsPerPage: rowsPerViewport(typeof window === 'undefined' ? 0 : window.innerHeight, pitch),
      focus: focusRow,
      // Bring the rendered window to the scroll position now, not on the
      // next scroll event (the page restoring a scroll position).
      update: updateRange,
      reveal: (i) => {
        const el = cellAt(i);
        if (el) { el.scrollIntoView({ block: 'nearest' }); return; }
        if (!outer.current || !pitch) return;
        const top = outer.current.getBoundingClientRect().top + window.scrollY + i * pitch;
        if (top < window.scrollY + 64) window.scrollTo(0, Math.max(0, top - 64));
        else if (top + pitch > window.scrollY + window.innerHeight) window.scrollTo(0, top + pitch - window.innerHeight);
      },
    };
  }

  // The roving tab stop follows focus, however it got there.
  const onFocus = (e) => {
    const id = e.target?.closest?.('[data-file-id]')?.getAttribute('data-file-id');
    if (id == null) return;
    const i = filesRef.current.findIndex((f) => String(f.id) === id);
    if (i >= 0) setActive((a) => (a === i ? a : i));
  };

  const head = <FileListHeader sort={sort} onSort={onSort} columns={shown} waiting={waiting} />;

  // Drag-to-select (useMarquee): which rows a viewport rectangle touches,
  // from the fixed row pitch — rows scrolled out of the window are not in
  // the DOM to be asked.
  if (marqueeRef) {
    marqueeRef.current = {
      hitsIn: (rect) => {
        const el = outer.current;
        if (!el) return [];
        if (!pitch) {
          const out = [];
          filesRef.current.forEach((_, i) => { const c = i < 60 ? cellAt(i) : null; if (c && overlaps(c.getBoundingClientRect(), rect)) out.push(i); });
          return out;
        }
        const b = el.getBoundingClientRect();
        return listHits({ rect, box: { left: b.left, top: b.top, right: b.right, bottom: b.bottom }, pitch, count: filesRef.current.length });
      },
    };
  }

  const beforeEl = typeof before === 'function' ? before(shown) : before;
  if (!files.length && !beforeEl) return emptyState || null;

  const first = range.start;
  const last = Math.min(files.length, range.end);
  const tabbable = active >= first && active < last ? active : first;

  return (
    <div className={`filelist${pending ? ' is-pending' : ''}`} style={style} ref={measureWidth} aria-busy={pending || undefined}>
      {head}
      {beforeEl}
      {files.length === 0 ? emptyState : (
        <div ref={outer} className="filelist-body" style={{ position: 'relative', height: files.length * pitch || undefined }}>
          <div
            role="listbox"
            aria-label={label}
            aria-multiselectable="true"
            ref={ref}
            onFocus={onFocus}
            style={{ position: 'absolute', top: 0, left: 0, right: 0, transform: `translateY(${first * pitch}px)` }}
          >
            {files.slice(first, Math.max(last, first + 1)).map((f, n) => {
              const i = first + n;
              const rowEditing = !!editing && editing.startsWith(`${f.id}\u0000`);
              return (
                <FileRow
                  key={f.id}
                  file={f}
                  selected={selected?.has(f.id) || false}
                  tabbable={i === tabbable}
                  editing={rowEditing ? editing : null}
                  shown={shown}
                  ctx={ctx}
                  handlers={handlers}
                  labelFor={labelFor}
                  badgesFor={badgesFor}
                  onMissingThumb={onMissingThumb}
                />
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export default memo(FileList);

/**
 * One row, memoized: it re-renders when its file, its selection, its tab
 * stop, the cell being edited in it or the columns change — not when a
 * neighbour's do.
 */
const FileRow = memo(function FileRow({ file: f, selected: isSel, tabbable, editing, shown, ctx, handlers, labelFor, badgesFor, onMissingThumb }) {
  const type = labelFor?.(f) || f.kind || '';
  const key = fileKey(f.id);
  const drag = handlers?.dragStart;
  return (
    <div
      role="option"
      aria-selected={isSel}
      data-file-id={f.id}
      className={`filelist-row filelist-cols${isSel ? ' is-selected' : ''}${editing ? ' is-editing' : ''}`}
      tabIndex={tabbable ? 0 : -1}
      onKeyDown={handlers ? (e) => handlers.keyDown(e, key) : undefined}
      onClick={handlers ? (e) => handlers.click(e, key) : undefined}
      onDoubleClick={handlers ? (e) => { ctx.intent.dblclick(); handlers.dblclick(e, key); } : undefined}
      draggable={!!drag && !editing}
      onDragStart={drag ? (e) => drag(e, key) : undefined}
    >
      <span className="filelist-thumb">
        <Thumb file={f} label={type} onMissingThumb={onMissingThumb} surface="row" />
      </span>
      <span className="filelist-name">
        <span className="truncate" title={f.name}>{f.name}</span>
        {badgesFor?.(f)}
      </span>
      {shown.map((c) => <Cell key={c.key} file={f} col={c} ctx={ctx} tabbable={tabbable} selected={isSel} editing={editing} />)}
      <span aria-hidden />
    </div>
  );
});

// ── Cells ────────────────────────────────────────────────────────────────────

function Cell({ file, col, ctx, tabbable, selected, editing }) {
  if (col.edit) return <EditableCell file={file} col={col} ctx={ctx} tabbable={tabbable} selected={selected} editing={editing} />;
  const md = file.metadata || {};
  switch (col.key) {
    case 'size':
      return <span className="filelist-cell filelist-num muted">{fmtSize(file.size) || '—'}</span>;
    case 'type': {
      // The format as the pill a placeholder tile wears; the kind's words
      // (and the MIME type) are the title.
      const type = ctx.labelFor?.(file) || file.kind || '';
      const format = fileFormat(file.name, file.mime);
      return (
        <span className="filelist-cell truncate" title={[type, file.mime].filter(Boolean).join(' · ') || undefined}>
          {format ? <span className="tag mono filelist-type">{format}</span> : <span className="muted">{type || '—'}</span>}
        </span>
      );
    }
    // The file's own dates where it came with them (lib/file-dates.js), which
    // is also what these two columns sort on — as "Today, 2:25 PM" while they
    // are recent (When).
    case 'modified':
      return <span className="filelist-cell filelist-date muted"><When at={whenModified(file)} relative /></span>;
    case 'added':
      return <span className="filelist-cell filelist-date muted"><When at={whenCreated(file)} relative /></span>;
    case 'added_by':
      return <span className="filelist-cell muted truncate" title={file.createdBy || undefined}>{file.createdBy || '—'}</span>;
    case 'duration':
      return <span className="filelist-cell filelist-num muted">{fmtDuration(md.duration) || '—'}</span>;
    case 'dimensions':
      return <span className="filelist-cell filelist-num muted">{md.width && md.height ? `${md.width} × ${md.height}` : '—'}</span>;
    case 'aspect_ratio':
      return <span className="filelist-cell filelist-num muted">{deriveAuto(file).aspect_ratio || '—'}</span>;
    case 'folder': {
      const where = file.folder || 'All files';
      if (!ctx.onOpenFolder) return <span className="filelist-cell muted truncate" title={where}>{where}</span>;
      return (
        <span className="filelist-cell">
          <button
            type="button"
            className="filelist-link truncate"
            tabIndex={tabbable ? 0 : -1}
            title={`Open ${where}`}
            onClick={(e) => { e.stopPropagation(); ctx.onOpenFolder(file.folder || ''); }}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            {where}
          </button>
        </span>
      );
    }
    default:
      return <span className="filelist-cell" />;
  }
}

const isMulti = (col) => col.edit === 'tags' || col.edit === 'multiselect';

function cellValue(file, col) {
  if (col.key === 'tags') return file.tags || [];
  return col.field ? file.metadata?.[col.field.key] : undefined;
}

const canon = (v) => {
  if (v == null || v === '' || (Array.isArray(v) && v.length === 0)) return null;
  return Array.isArray(v) ? v.map(String) : String(v);
};
const sameValue = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const textOf = (v) => (Array.isArray(v) ? v.join(', ') : v == null ? '' : String(v));

const SOON_MS = 30 * 24 * 60 * 60 * 1000;

function CellValue({ value, col, usageRights }) {
  const local = useHydrated();
  if (canon(value) == null) return <span className="cell-empty">—</span>;
  if (isMulti(col)) {
    const list = Array.isArray(value) ? value : [value];
    return (
      <span className="cell-chips">
        {list.map((v) => <span key={v} className="tag">{v}</span>)}
      </span>
    );
  }
  if (col.edit === 'date') {
    const day = localDay(value);
    // Until the page has hydrated, the stored value as it is (see When).
    if (!day || !dateFmt || !local) return <span className="truncate">{String(value)}</span>;
    // The list's reading of the usage-rights rule in lib/dam.js expiryState:
    // an expiry date that has passed, or is within thirty days.
    let state = '';
    if (usageRights && /expir/i.test(col.field?.key || '')) {
      const t = day.getTime();
      if (t < Date.now()) state = ' is-expired';
      else if (t - Date.now() < SOON_MS) state = ' is-soon';
    }
    return <span className={`cell-date${state}`}>{dateFmt.format(day)}</span>;
  }
  return <span className="truncate">{String(value)}</span>;
}

function EditableCell({ file, col, ctx, tabbable, selected, editing: rowEditing }) {
  const value = cellValue(file, col);
  const id = `${file.id}\u0000${col.key}`;
  const editing = rowEditing === id;
  const button = useRef(null);
  const refocus = useRef(false);
  // Whether the row was the whole selection when this press began — before
  // the click it makes has selected it. Only then is a click the slow second one.
  const wasSelected = useRef(false);

  // Back to the cell after a keyboard Enter or Escape, so the next Tab or
  // arrow carries on from here rather than from the top of the page.
  useEffect(() => {
    if (!editing && refocus.current) {
      refocus.current = false;
      button.current?.focus({ preventScroll: true });
    }
  }, [editing]);

  const display = <CellValue value={value} col={col} usageRights={ctx.usageRights} />;
  if (!ctx.canEdit) return <span className="filelist-cell">{display}</span>;

  if (editing) {
    const done = (next, viaKey) => {
      refocus.current = !!viaKey;
      ctx.setEditing(null);
      if (next !== undefined && !sameValue(next, value)) ctx.onEdit?.(file, col, next);
    };
    const Editor = isMulti(col) ? MultiEditor : SingleEditor;
    return (
      <span className="filelist-cell is-editing">
        <Editor col={col} value={value} suggestions={ctx.suggestionsFor?.(col) || []} onDone={done} />
      </span>
    );
  }

  const start = () => ctx.setEditing(id);
  return (
    <span className="filelist-cell">
      <button
        ref={button}
        type="button"
        className="cell-edit"
        tabIndex={tabbable ? 0 : -1}
        onPointerDown={() => { wasSelected.current = selected && ctx.soleSelected(file.id); }}
        // The click goes on to the row, which selects it. A slow second
        // click on a row that was already selected edits this cell; a
        // double-click cancels that and opens the file (FileRow).
        onClick={(e) => {
          ctx.intent.click({ wasSelected: wasSelected.current, detail: e.detail, modified: e.metaKey || e.ctrlKey || e.shiftKey }, start);
          wasSelected.current = false;
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); e.stopPropagation(); ctx.intent.cancel(); start(); }
        }}
        aria-label={`${col.label}: ${textOf(value) || 'empty'}. Edit`}
        title={`Edit ${col.label}`}
      >
        {display}
      </button>
    </span>
  );
}

// Keep a click or key inside an editor from reaching the row, where it would
// select, open or drag the file.
const stop = (e) => e.stopPropagation();

/** Text, date and single-choice fields: a control in the cell itself. */
function SingleEditor({ col, value, suggestions, onDone }) {
  const ref = useRef(null);
  const settled = useRef(false);
  const listId = useId();
  const [draft, setDraft] = useState(value == null ? '' : String(value));
  const type = col.edit;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    if (type === 'text') el.select();
  }, [type]);

  const finish = (commit, viaKey, raw = draft) => {
    if (settled.current) return;
    settled.current = true;
    const v = String(raw || '').trim();
    onDone(commit ? (v || null) : undefined, viaKey);
  };

  const common = {
    ref,
    className: 'input cell-input',
    'aria-label': col.label,
    onClick: stop,
    onDoubleClick: stop,
    onPointerDown: stop,
    onBlur: (e) => finish(true, false, e.currentTarget.value),
    onKeyDown: (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); finish(true, true, e.currentTarget.value); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false, true); }
    },
  };

  if (type === 'select') {
    const options = [...new Set([...(col.field?.options || []), ...suggestions, ...(draft ? [draft] : [])])];
    return (
      <select {...common} value={draft} onChange={(e) => { setDraft(e.target.value); finish(true, true, e.target.value); }}>
        <option value="">—</option>
        {options.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    );
  }
  if (type === 'date') {
    return <input {...common} type="date" value={draft.slice(0, 10)} onChange={(e) => setDraft(e.target.value)} />;
  }
  return (
    <>
      <input {...common} type="text" value={draft} onChange={(e) => setDraft(e.target.value)} list={suggestions.length ? listId : undefined} autoComplete="off" />
      {suggestions.length > 0 && (
        <datalist id={listId}>
          {suggestions.slice(0, 50).map((s) => <option key={s} value={s} />)}
        </datalist>
      )}
    </>
  );
}

/**
 * Tags and multi-value fields: a small panel over the cell with a field to
 * add a value and a checklist of the values already in use, the file's own
 * ticked and first. Done, Enter in an empty field or clicking away saves;
 * Escape or Cancel leaves the file as it was.
 */
function MultiEditor({ col, value, suggestions, onDone }) {
  const isTags = col.edit === 'tags';
  // Tags are stored lowercased (normalizeTags in lib/db.js); showing them
  // that way here means what is ticked is what will be saved.
  const norm = useCallback((s) => (isTags ? String(s).trim().toLowerCase() : String(s).trim()), [isTags]);
  const [picked, setPicked] = useState(() => (Array.isArray(value) ? value.map(String) : value ? [String(value)] : []));
  const [text, setText] = useState('');
  const [place, setPlace] = useState({ up: false, dx: 0 });
  const box = useRef(null);
  const input = useRef(null);
  const settled = useRef(false);
  const latest = useRef(picked);
  latest.current = picked;

  const finish = useCallback((commit, viaKey) => {
    if (settled.current) return;
    settled.current = true;
    onDone(commit ? latest.current : undefined, viaKey);
  }, [onDone]);

  useEffect(() => { input.current?.focus({ preventScroll: true }); }, []);

  // Open upward when there is no room below — a row near the bottom of the
  // window would otherwise put the checklist off screen — and slide left
  // when the column is the last one, near the window's right edge.
  useLayoutEffect(() => {
    const r = box.current ? measureStill(box.current) : null;
    if (!r) return;
    const up = r.bottom > window.innerHeight - 8 && r.top - r.height > 8;
    const dx = r.right > window.innerWidth - 8 ? Math.round(window.innerWidth - 8 - r.right) : 0;
    if (up || dx) setPlace({ up, dx });
  }, []);

  useEffect(() => {
    const onDown = (e) => { if (!box.current?.contains(e.target)) finish(true, false); };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [finish]);

  const toggle = (v) => setPicked((p) => (p.includes(v) ? p.filter((x) => x !== v) : [...p, v]));
  const add = (raw) => {
    const v = norm(raw);
    if (!v) return;
    setPicked((p) => (p.includes(v) ? p : [...p, v]));
    setText('');
  };

  const known = [...new Set([...picked, ...(col.field?.options || []), ...suggestions.map(String)])];
  const q = text.trim().toLowerCase();
  const list = known
    .filter((v) => !q || v.toLowerCase().includes(q))
    .sort((a, b) => Number(picked.includes(b)) - Number(picked.includes(a)));
  const exact = known.some((v) => v.toLowerCase() === norm(text).toLowerCase());

  return (
    <div
      ref={box}
      className={`cell-pop${place.up ? ' is-up' : ''}`}
      style={place.dx ? { transform: `translateX(${place.dx}px)` } : undefined}
      onClick={stop}
      onDoubleClick={stop}
      onPointerDown={stop}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') { e.preventDefault(); finish(false, true); }
      }}
    >
      <input
        ref={input}
        className="input cell-input"
        value={text}
        placeholder={isTags ? 'Add a tag…' : `Add to ${col.label}…`}
        aria-label={`Add to ${col.label}`}
        autoComplete="off"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          // The field's own value, not `text`: a key that lands before the
          // previous keystroke's render would otherwise see the old one.
          const typed = e.currentTarget.value;
          if (e.key === 'Enter') {
            e.preventDefault();
            if (typed.trim()) add(typed);
            else finish(true, true);
          } else if (e.key === 'Backspace' && !typed && picked.length) {
            setPicked((p) => p.slice(0, -1));
          }
        }}
      />
      <div className="cell-pop-list" role="group" aria-label={col.label}>
        {list.map((v) => (
          <label key={v} className="cell-pop-row">
            <input type="checkbox" checked={picked.includes(v)} onChange={() => toggle(v)} />
            <span className="truncate">{v}</span>
          </label>
        ))}
        {text.trim() && !exact && (
          <button type="button" className="cell-pop-add" onClick={() => { add(text); input.current?.focus(); }}>
            Add “{norm(text)}”
          </button>
        )}
        {!list.length && !text.trim() && <p className="small muted cell-pop-empty">Type to add one.</p>}
      </div>
      <div className="cell-pop-foot">
        <span className="small muted">{picked.length ? `${picked.length} chosen` : 'None'}</span>
        <div className="spacer" />
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => finish(false, true)}>Cancel</button>
        <button type="button" className="btn btn-primary btn-sm" onClick={() => finish(true, true)}>Done</button>
      </div>
    </div>
  );
}
