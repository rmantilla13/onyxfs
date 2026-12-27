'use client';

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useTransition } from 'react';
import { flushSync } from 'react-dom';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import { buildFacets, fileMatchesFacets, hasAnyFacet, deriveAuto, expiryState } from '@/lib/dam';
import { reviewBadges } from '@/app/components/review/badges';
import { lazyThumbnailBackfill, mergeBackfilled } from '@/lib/backfill';
import { createUploadQueue, filesFromDrop, filesFromInput, joinFolder } from '@/lib/upload-queue';
import FileGrid from '@/app/components/ui/FileGrid';
import FileList from '@/app/components/ui/FileList';
import FilterPanel, { ActiveFilters, countActive } from '@/app/components/ui/FilterPanel';
import InfoDialog from '@/app/components/ui/InfoDialog';
import ShareDialog from '@/app/components/ShareDialog';
import { useDownloadAs } from '@/app/components/download/DownloadAs';
import { DriveList, DriveMembersDialog } from '@/app/components/Drives';
import { LAST_DRIVE_COOKIE } from '@/lib/drive-access';
import { heldList } from '@/lib/held-list';
import NewDriveDialog from '@/app/components/drives/NewDriveDialog';
import { useDeleteDrive } from '@/app/components/drives/DeleteDriveConfirm';
import { modKey, isTyping } from '@/lib/keys';
import { listingCache, listingKey, returnSlot } from '@/lib/listing-cache';
import { mergeFirstPage, keepUnchanged } from '@/lib/listing-merge';
import { setHandoff, getHandoff, rememberReturn, markReady, holdPictures, releasePictures } from '@/lib/file-handoff';
import {
  VIEW_STORAGE_KEY, parseView, availableColumns, resolveColumns, COLUMNS_STORAGE_KEY, METADATA_PREFIX,
} from '@/lib/list-columns';
import {
  BUILTIN_VIEWS, DEFAULT_VIEW_ID, LOCAL_VIEWS_KEY, SIDEBAR_KEY, resolveView, stateFromView, viewSettings, sameSettings,
  parseLocalViews, withLocalView, legacyView, viewsForDrive, listingParams, isRecursive, normalizeDisplay,
} from '@/lib/views';
import { driveColor } from '@/lib/drive-color';
import { coverChangeable, effectiveKind } from '@/lib/media';
import { redrawOffered } from '@/lib/preview-jobs';
import { probedNow } from '@/lib/decode-probe';
import { isReviewableKind } from '@/lib/review';
import UploadPanel from '@/app/components/ui/UploadPanel';
import { useToast } from '@/app/components/ui/Toast';
import { useConfirm } from '@/app/components/ui/Confirm';
import { usePrompt } from '@/app/components/ui/Prompt';
import { useFolderPicker } from '@/app/components/ui/FolderPicker';
import { MenuItem, MenuSeparator, MenuLabel } from '@/app/components/ui/Menu';
import { useContextMenu } from '@/app/components/ui/ContextMenu';
import useMarquee, { MarqueeRect } from '@/app/components/ui/useMarquee';
import useMacApp from '@/app/components/useMacApp';
import OfflineMark from '@/app/components/ui/OfflineMark';
import { offlineMarks, keptWith } from '@/lib/offline-marks';
import { canFor, canForSome } from './can-for';
import { fileKey, folderKey, parseKey, splitKeys } from '@/lib/selection';
import FolderDrop, { DRAG_FILES, DRAG_FOLDER, DRAG_ITEMS, startFolderDrag } from './FolderDrop';
import StarredFolders from './StarredFolders';
import CollectionsList from './CollectionsList';
import CollectionEditor from './CollectionEditor';
import StrandedCollection from './StrandedCollection';
import FolderMetaDialog from './FolderMetaDialog';
import CollectionBar from './CollectionBar';
import DragLayer, { beginDrag, paneDrop } from './DragPreview';
import { FolderTiles, FolderRows, MAX_TILES } from './FolderItems';
import { forgetFolderPreviews } from './useFolderPreview';
import FilesHeader from './FilesHeader';
import FilesToolbar, { MoreMenu } from './FilesToolbar';
import DisplayPopover from './DisplayPopover';
import ViewMenu from './ViewMenu';
import useSelectionModel from './useSelectionModel';
import useLongPress from './useLongPress';
import { isTouch } from './usePointerIntent';
import {
  folderNameProblem, fileNameProblem, parentOf, baseName, isWithin, rebase, mapLimit, cleanFolder, folderStats, folderSummaries,
} from '@/lib/folder-ops';
import {
  outermostFolders, planMove, sumSummaries, describeItems, deleteWords, movedWords, deletedWords,
} from '@/lib/bulk-items';
import Icon from '@/app/components/ui/Icon';
import { startActivity, countOf } from '@/lib/activity';
import { TRASH_RETENTION_DAYS } from '@/lib/storage-report';
import { readNdjson, isNdjson } from '@/lib/ndjson';

const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

// The grid and the list are what most pages show; the other two layouts
// load with the first page that shows one — rendered on the server all the
// same, and preloaded for it — and the dialogs for keeping views and adding
// a field load when one is first opened.
const TileGrid = dynamic(() => import('@/app/components/ui/TileGrid'));
const ColumnView = dynamic(() => import('./ColumnView'));
const SaveViewDialog = dynamic(() => import('./ViewDialogs').then((m) => m.SaveViewDialog), { ssr: false });
const ManageViewsDialog = dynamic(() => import('./ViewDialogs').then((m) => m.ManageViewsDialog), { ssr: false });
const NewFieldDialog = dynamic(() => import('@/app/components/ui/NewFieldDialog'), { ssr: false });
const CoverDialog = dynamic(() => import('@/app/components/video/CoverDialog'), { ssr: false });
// Once the page is idle, the other layouts are fetched too, so choosing one
// in Display never waits on the network.
let layoutsAsked = false;
function prefetchLayouts() {
  if (layoutsAsked || typeof window === 'undefined') return;
  layoutsAsked = true;
  const go = () => { import('@/app/components/ui/TileGrid'); import('./ColumnView'); };
  if ('requestIdleCallback' in window) window.requestIdleCallback(go, { timeout: 4000 });
  else setTimeout(go, 2000);
}

// The opening shell and Quick Look are not needed to show a folder, so they
// are not part of the page's first load. They are fetched ahead of the
// double-click or the Space that needs them: at once on a key or a mouse
// press; otherwise when the page comes to rest (300 ms without a scroll or a
// touch) after someone has done anything at all, or ten seconds after it
// loaded — never in the middle of a scroll. Until the shell has loaded, an
// open leaves the folder on screen (not a blank frame).
const VIEWERS_REST_MS = 300;
const VIEWERS_IDLE_MS = 10000;
const viewers = { FileOpening: null, QuickLook: null, promise: null };
function loadViewers() {
  viewers.promise ||= Promise.all([
    import('@/app/components/file/FileOpening'),
    import('@/app/components/quicklook/QuickLook'),
  ]).then(([a, b]) => {
    viewers.FileOpening = a.default;
    viewers.QuickLook = b.default;
    // Then the file page's own code and styles, which a first open would
    // otherwise fetch one after the other once its data is in.
    import('@/app/components/file/FileDetail').catch(() => {});
  }, (e) => { viewers.promise = null; throw e; });
  return viewers.promise;
}
const NO_FACETS = [];
const LAYOUT_CHOICES = [
  { key: 'grid', label: 'Grid' }, { key: 'list', label: 'List' }, { key: 'tile', label: 'Tiles' }, { key: 'column', label: 'Columns' },
];

// What a view filtered to kinds of file calls them, for its empty state.
const KIND_WORDS = { image: 'images', video: 'videos', audio: 'audio files', doc: 'documents', other: 'other files' };
// A file's type as its card says it where there is no picture ("PDF").
const kindLabel = (f) => deriveAuto(f).format || f.kind;

// What a drag-to-select may not start on: anything with a press of its own.
const MARQUEE_SKIP = [
  '[data-file-id]', '[data-folder]', '[data-drive]', 'a', 'button', 'input', 'textarea', 'select', 'label',
  '[contenteditable]', '[role="button"]', '.filelist-head', '.ctx-menu', '.menu', '.cell-pop', 'dialog',
].join(', ');

// How many files Select all will load and select in one go. Beyond it, a
// folder is moved a few thousand at a time.
const SELECT_ALL_CAP = 5000;
// The most rows one listing request answers with (lib/file-query.js).
const SELECT_ALL_PAGE = 500;
// Downloading the selection: past this many it asks first, and the files
// start this far apart, which browsers take better than all at once.
const DOWNLOAD_ASK = 10;
const DOWNLOAD_GAP_MS = 350;
// Moves in flight at once: each is a copy and a delete in the bucket.
const MOVE_PARALLEL = 6;
// Files put in the trash per request (POST /api/files/trash).
const TRASH_BATCH = 200;
// Files per restore request: what POST /api/files/trash/restore takes.
const RESTORE_BATCH = 200;
// Folders asked at once what a delete of them would take (?summary=).
const SUMMARY_PARALLEL = 6;

// Whether the filter panel was left open, and whether the sidebar is shown
// (lib/views.js SIDEBAR_KEY), per browser.
const FILTERS_STORAGE_KEY = 'onyx.files.filters';
const SIDEBAR_STORAGE_KEY = SIDEBAR_KEY;

// The built-in views' changes, the filter panel and the sidebar are kept in
// cookies as well as localStorage, so the server renders the page the way it
// will be shown (app/files/page.js reads them): a list is a list from the
// first byte, and a hidden sidebar never flashes open.
function setViewCookie(name, value) {
  try { document.cookie = `${name}=${encodeURIComponent(value)}; path=/files; max-age=31536000; samesite=lax`; } catch {}
}
function clearViewCookie(name) {
  try { document.cookie = `${name}=; path=/files; max-age=0; samesite=lax`; } catch {}
}

// A cookie holds about 4 KB. A built-in's fields are what can make its copy
// large, and they are the part a first paint can most do without: past this,
// the cookie keeps everything else and the fields come from localStorage.
const COOKIE_MAX = 3000;
function localViewsCookie(local) {
  const full = JSON.stringify(local);
  if (encodeURIComponent(full).length <= COOKIE_MAX) return full;
  const lean = Object.fromEntries(Object.entries(local).map(([id, v]) => {
    if (!v.display) return [id, v];
    const { fields: _fields, ...rest } = v.display;
    return [id, { ...v, display: rest }];
  }));
  return JSON.stringify(lean);
}

// Where the open folder came from, kept in the history entry itself. Only
// our keys are passed: Next.js copies its own in, and an object that already
// carries them is taken for one of Next's internal writes and not synced to
// useSearchParams (see the pushState patch in next/dist/.../app-router).
const historyState = () => {
  const s = typeof window !== 'undefined' ? window.history.state : null;
  return { depth: Number(s?.onyxDepth) || 0, from: typeof s?.onyxFrom === 'string' ? s.onyxFrom : null };
};

/**
 * One page of a listing from GET /api/files: { files, cursor }. The same
 * request whether it is for the folder on screen or a prefetch.
 *
 * A folder lists what is in it, like a disk: its own files, with its
 * subfolders as tiles — at the top level too, which used to list every file
 * in the library, so an uploaded folder's files looked as if they had been
 * poured out beside it. A view that flattens (`flat`), and a search, look
 * through everything beneath the folder instead (lib/views.js listingOpts,
 * which the server render uses too).
 */
async function fetchListing({ filespaceId, folder, query, kinds, sort, flat = false, collection = '' }, after = null, limit = null) {
  const p = listingParams({ folder, query, kinds, sort, flat }, { filespaceId, cursor: after, collection, limit });
  const r = await fetch(`/api/files?${p}`);
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Request failed (${r.status})`);
  const data = await r.json();
  return { files: data.files || [], cursor: data.cursor || null };
}

/**
 * The collections this page last knew, held for the document rather than
 * the mount (lib/held-list.js — in the browser only): the router remounts
 * the page on Back from a file with the props of an earlier render, and a
 * list from that would drop every collection made since. A mount starts
 * from what is held and asks again, and only the newest answer is shown.
 */
const heldCollections = heldList();

/**
 * The server renders (`initial`) this page has had, used or not. The router
 * brings one again on Back from another page, and on a drive reopened within
 * half a minute; files may have been renamed or deleted since it was made.
 */
const takenRenders = new WeakSet();

/**
 * `drives` are the filespaces this person may open (listFilespacesForSpace);
 * `filespaceId` is the drive being shown ('' is All files). `library` says
 * whether there is an All files at all (lib/authz.js libraryOpen); without
 * one the page is always a drive's, or — `noDrive` — says they are in none.
 *
 * `initial` is what the server already rendered (app/files/page.js): the
 * first page of the folder in the URL and the folder tree, so the directory
 * is on screen in the first paint. Its `key` (listingKey) says which listing
 * it answers; a drive switch brings a new one.
 *
 * `view` is the view the server rendered it with (lib/views.js resolveView,
 * this browser's changes to a built-in included, from their cookie copy
 * `initialLocal`, and `initialLegacy` — the grid/list choice kept before
 * there were views); `views` the person's saved views they can still see;
 * `initialQuery` a search from the URL (?q=).
 *
 * `folderLinks` says the role may make a folder's links (public and password
 * links: shares.public); without it the folder Share dialog only lists and
 * revokes. The route decides again, the folder's drive and grants included.
 */
export default function FilesClient({
  flags, canWrite, reviewLinks = false, folderLinks = false, schema: initialSchema, filespaceId, isAdmin = false,
  library = true, noDrive = false, canMakeCollections: canMakeCollectionsHere = false, canTrash = false, viewer = null,
  drives = [], initial = null, initialFiltersOpen = false, initialSidebarOpen = true, initialStars = [], initialCollections = [],
  view: initialViewDef = null, views: initialViews = [], initialLocal = {}, initialLegacy = null, initialQuery = '',
}) {
  // Back from a file this page opened: the listing as it was left — every
  // page that had loaded, the search and filters, the scroll and the file
  // just viewed (returnSlot, saved by openFile). Only ever in this browser
  // and on a client navigation, so a server render never sees one.
  const searchParams = useSearchParams();
  const [returned] = useState(() => (typeof window === 'undefined' ? null
    : returnSlot.match({ filespaceId, folder: cleanFolder(searchParams.get('folder') || '') })));
  useEffect(() => { if (returned) returnSlot.clear(); }, [returned]);
  const [files, setFiles] = useState(() => returned?.files || initial?.files || []);
  const [folders, setFolders] = useState(() => initial?.folders || []);
  const [loading, setLoading] = useState(!initial && !returned);
  const [loadingMore, setLoadingMore] = useState(false);
  const [cursor, setCursor] = useState(() => (returned ? returned.cursor : initial?.cursor) || null);
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;
  const filesRef = useRef(files);
  filesRef.current = files;
  // Drive and library usage for the drive list: asked for after the page is
  // on screen (/api/filespaces/usage), never while it renders.
  const [usage, setUsage] = useState({ usage: {}, library: null });
  const driveUsage = usage.usage;
  const [error, setError] = useState(null);
  // State rather than the prop alone: adding a field from the list's column
  // picker extends it without a reload.
  const [schema, setSchema] = useState(initialSchema);

  // The open folder lives in the URL (?folder=), so a folder is a link that
  // survives a reload, and the browser's Back and Forward — the mouse's back
  // button, ⌘[ — walk between folders the way they do between pages.
  const folder = cleanFolder(searchParams.get('folder') || '');
  // A collection open instead (?collection=): its files, from the whole of
  // the drive, in place of a folder's (lib/collections.js).
  const collectionId = searchParams.get('collection') || '';

  // ── The view ──────────────────────────────────────────────────────────────
  // What is on screen is a view (lib/views.js): one of the built-ins or one
  // of the person's own, named in the URL (?view=) so it can be linked. The
  // page holds its settings as state — kinds, facets, search, sort, display —
  // so they can be changed; a built-in's changes are kept in this browser
  // (`local`), a saved view's are unsaved until Save to view.
  const [customViews, setCustomViews] = useState(initialViews);
  const [local, setLocal] = useState(initialLocal || {});
  const [legacy, setLegacy] = useState(initialLegacy);
  const [first] = useState(() => {
    if (returned?.display) {
      return {
        viewId: returned.viewId || DEFAULT_VIEW_ID, kinds: returned.kinds || [], facets: returned.facets || {},
        query: returned.query || '', sort: returned.sort || 'new', display: normalizeDisplay(returned.display),
      };
    }
    const v = initialViewDef || resolveView(DEFAULT_VIEW_ID, { local: initialLocal, legacy: initialLegacy });
    const st = stateFromView(v);
    // Metadata filters follow the flag: with it off there is nothing to show
    // them in, and a filter nobody can see is a folder that looks half empty.
    return { viewId: v.id, ...st, facets: flags.metadata ? st.facets : {}, query: initialQuery || st.query };
  });
  const [viewId, setViewId] = useState(first.viewId);
  const [query, setQuery] = useState(first.query);
  const [kinds, setKinds] = useState(first.kinds);
  const [sort, setSort] = useState(first.sort);
  const [facets, setFacets] = useState(first.facets);
  const [display, setDisplay] = useState(first.display);
  const view = useMemo(
    () => resolveView(viewId, { custom: customViews, local, legacy }) || resolveView(DEFAULT_VIEW_ID, { local, legacy }),
    [viewId, customViews, local, legacy],
  );
  // Columns always show one folder at a time; every other layout may flatten.
  const flat = display.flatten && display.layout !== 'column';
  const layout = display.layout;
  const [selected, setSelectedIds] = useState(() => new Set());
  // Select all may have pages to load before it selects (selectAll). Setting
  // the selection meanwhile calls it off, even when that changes nothing:
  // Escape with nothing selected, a click on the one file already selected.
  const [selectingAll, setSelectingAll] = useState(false);
  const selectionSets = useRef(0);
  const setSelected = useCallback((next) => {
    selectionSets.current++;
    setSelectingAll(false);
    setSelectedIds(next);
  }, []);
  // The Mac app's offline and Finder actions, when running inside it.
  const mac = useMacApp();
  // What it keeps offline, as marks on the cards, rows, folders and drives
  // (lib/offline-marks.js). Nothing outside the app, where nothing is kept.
  const marks = useMemo(
    () => (mac.inApp ? offlineMarks({ pinned: mac.pinned, pinnedFolders: mac.pinnedFolders, driveId: filespaceId, drives }) : null),
    [mac.inApp, mac.pinned, mac.pinnedFolders, filespaceId, drives],
  );
  const keptFolder = useCallback((path) => !!marks?.folder(path).kept, [marks]);
  const keptDrive = useCallback((id) => !!marks?.drive(id), [marks]);
  const keptFile = useCallback((f) => !!marks?.file(f), [marks]);
  // "Kept offline with “Footage”" for a file its folder keeps, naming the
  // drive when that is what is kept; null for one kept on its own.
  const fileKeptWords = useCallback((f) => {
    const by = marks?.fileKeptBy(f);
    if (!by) return null;
    const root = by.scope === 'library' ? 'All files' : drives.find((d) => `drive.${d.id}` === by.scope)?.name;
    return keptWith(by.path, root);
  }, [marks, drives]);
  const [uploadSnap, setUploadSnap] = useState(null);
  const [dragging, setDragging] = useState(false);
  // The facet filters live in a panel under the toolbar, open only while
  // someone is adjusting them; what is applied shows as chips beside Filters.
  const [filtersOpen, setFiltersOpen] = useState(!!initialFiltersOpen);
  const [sidebarOpen, setSidebarOpen] = useState(!!initialSidebarOpen);
  // Their starred folders, in any drive (Starred folders, below).
  const [stars, setStars] = useState(initialStars);
  const [addingField, setAddingField] = useState(false);
  // Save current view…, and Manage views…
  const [savingView, setSavingView] = useState(false);
  const [managingViews, setManagingViews] = useState(false);
  // What "Get info" is showing, if anything (InfoDialog).
  const [info, setInfo] = useState(null);
  // The file the Share dialog is open for — or the folder (its path here).
  const [sharing, setSharing] = useState(null);
  const [sharingFolder, setSharingFolder] = useState(null);
  // The video whose cover is being changed (CoverDialog).
  const [covering, setCovering] = useState(null);
  // Drives: the New drive dialog, and the drive whose members are open.
  const [newDrive, setNewDrive] = useState(false);
  const [membersOf, setMembersOf] = useState(null);
  const activeDrive = drives.find((d) => d.id === filespaceId) || null;
  // The top of whatever is being shown: a drive's name, or the library.
  const rootName = activeDrive?.name || 'All files';
  const router = useRouter();
  const toast = useToast();
  const { confirm, confirmElement } = useConfirm();
  const { deleteDrive: confirmDeleteDrive, deleteElement } = useDeleteDrive();
  const { prompt, promptElement } = usePrompt();
  const { pick, pickerElement } = useFolderPicker();
  const { openMenu, contextMenuElement } = useContextMenu();
  // Download as… — another format or size (app/components/download/).
  const downloadAs = useDownloadAs();

  const inputRef = useRef(null);
  const folderInputRef = useRef(null);
  const dragDepth = useRef(0);
  const sentinelRef = useRef(null);
  // Guards against a stale response from a superseded filter overwriting the
  // results of a newer one — without this, fast typing can leave the grid
  // showing the results of a query the user has already moved past.
  const requestRef = useRef(0);

  // Which listing is on screen, as a key: the cache (lib/listing-cache.js)
  // and the server-rendered first page are both matched against it.
  const currentKey = listingKey({ filespaceId, folder, query, kinds, sort, flat, collection: collectionId });

  /**
   * Fetch one page. `after` is the opaque cursor from the previous page; with
   * no cursor this is a fresh query and replaces the grid rather than
   * appending to it. `quiet` keeps the grid up while it refetches, for the
   * refreshes an upload batch triggers as files land. A first page is kept
   * in the listing cache, so coming back to it is instant.
   */
  const fetchPage = useCallback(async (after = null, quiet = false) => {
    const token = ++requestRef.current;
    const key = listingKey({ filespaceId, folder, query, kinds, sort, flat, collection: collectionId });
    if (after) setLoadingMore(true);
    else if (!quiet) setLoading(true);
    setError(null);
    try {
      const ask = () => fetchListing({ filespaceId, folder, query, kinds, sort, flat, collection: collectionId }, after);
      // Pointed at a moment ago: that answer is already on its way (prefetch,
      // below). Taken over, so that a second click asks for itself, and given
      // a second: a request that hangs must not hold the folder shut.
      const asked = prefetching.current;
      const early = !after && !quiet && asked.get(key);
      if (early) asked.delete(key);
      const data = await (early
        ? Promise.race([early, new Promise((_, no) => { setTimeout(no, 1000); })]).catch(ask)
        : ask());
      // Not kept if the listings were dropped while it was on its way.
      if (!after && asked === prefetching.current) listingCache.set(key, data);
      if (token !== requestRef.current) return; // superseded
      // Asked before a rename and answered after it: it may have the old name.
      if (quiet && asked !== prefetching.current) return fetchPageRef.current(null, true);
      if (after) {
        const all = [...filesRef.current, ...(data.files || [])];
        setFiles(all);
        setCursor(data.cursor || null);
        listingCache.extend(key, { files: all, cursor: data.cursor || null });
      } else if (quiet && filesRef.current.length > (data.files || []).length) {
        // A quiet refresh (uploads landing, a stale listing revalidating) of
        // a listing scrolled past its first page: the fresh first page is
        // folded in, and every page below it stays (lib/listing-merge.js) —
        // rather than collapsing the scroll back to the top every second.
        const m = mergeFirstPage({ files: filesRef.current, cursor: cursorRef.current }, data);
        const all = keepUnchanged(filesRef.current, m.files);
        setFiles(all);
        setCursor(m.cursor || null);
        listingCache.extend(key, { files: all, cursor: m.cursor || null });
      } else {
        setFiles(quiet ? keepUnchanged(filesRef.current, data.files || []) : data.files || []);
        setCursor(data.cursor || null);
      }
      if (!after) landedRef.current?.(key);
    } catch (e) {
      if (token === requestRef.current) setError(e.message);
    } finally {
      if (token === requestRef.current) { setLoading(false); setLoadingMore(false); }
    }
  }, [folder, query, kinds, sort, flat, filespaceId, collectionId]);

  // The listings being prefetched, key → promise: a click that comes before
  // one lands waits for it rather than asking again.
  const prefetching = useRef(new Map());
  const fetchPageRef = useRef(fetchPage);
  fetchPageRef.current = fetchPage;

  // After anything that changes files: drop every cached listing (which
  // folders a move or an upload touched is not worth working out) and fetch.
  // `generation` counts those changes, for what keeps listings of its own
  // (the Column layout's other columns). `load` and `refresh` fetch what is
  // open by the time they are called: after a slow change, that may be
  // another folder.
  const [generation, setGeneration] = useState(0);
  const dropListings = useCallback(() => { listingCache.clear(); prefetching.current = new Map(); setGeneration((g) => g + 1); }, []);
  const load = useCallback(() => { dropListings(); return fetchPageRef.current(null); }, [dropListings]);
  const refresh = useCallback(() => { dropListings(); return fetchPageRef.current(null, true); }, [dropListings]);

  // Opening a folder, changing the sort, searching: from the cache when it
  // has this listing — at once, and refetched quietly behind it if it is not
  // fresh — and from the network when it does not.
  const show = useCallback(() => {
    const hit = listingCache.get(currentKey);
    if (!hit) return fetchPage(null);
    ++requestRef.current; // a slower answer for where we were must not land here
    setFiles(hit.files || []);
    setCursor(hit.cursor || null);
    setLoading(false);
    setLoadingMore(false);
    setError(null);
    landedRef.current?.(currentKey);
    if (!hit.fresh) fetchPage(null, true);
    return undefined;
  }, [currentKey, fetchPage]);

  // Prefetch: pointing at a folder for a moment fetches its first page into
  // the cache, so the click that follows shows it with no wait. Not for a
  // listing the cache already has fresh, nor kept if the listings were
  // dropped while it was on its way: it may be from before the change.
  const prefetch = useCallback((path) => {
    const params = { filespaceId, folder: path, query, kinds, sort, flat };
    const key = listingKey(params);
    const asked = prefetching.current;
    if (listingCache.isFresh(key) || asked.has(key)) return;
    const data = fetchListing(params);
    asked.set(key, data);
    data.then((d) => { if (prefetching.current.get(key) === data) listingCache.set(key, d); }, () => {})
      .finally(() => { if (asked.get(key) === data) asked.delete(key); });
  }, [filespaceId, query, kinds, sort, flat]);
  const hover = useRef({ path: null, timer: null });
  const onFolderHover = (e) => {
    const el = e.target?.closest?.('[data-folder]');
    const path = el ? cleanFolder(el.dataset.folder || '') : null;
    if (path === hover.current.path) return;
    hover.current.path = path;
    clearTimeout(hover.current.timer);
    if (path === null || path === folder) return;
    hover.current.timer = setTimeout(() => prefetch(path), 70);
  };
  // Opened before the pointer had rested on it: nothing left to prefetch.
  useEffect(() => () => clearTimeout(hover.current.timer), [folder]);

  // The folder tree, loaded once per filespace and again only after an upload
  // or a removal changes what is in a folder. It used to ride along with every
  // first page, so each filter change and search keystroke re-counted the
  // whole library and downloaded a couple of hundred kilobytes of tree.
  const loadUsage = useCallback(async () => {
    try {
      const r = await fetch('/api/filespaces/usage');
      if (r.ok) setUsage(await r.json());
    } catch {}
  }, []);

  const loadFolders = useCallback(async () => {
    loadUsage();
    // What changed the tree changed what the folders' previews show.
    forgetFolderPreviews(filespaceId || '');
    try {
      const r = await fetch(`/api/files/folders${filespaceId ? `?filespace=${encodeURIComponent(filespaceId)}` : ''}`);
      if (!r.ok) return;
      const data = await r.json();
      if (filespaceId !== live.current.filespaceId) return; // another drive is open by now
      setFolders(data.folders || []);
    } catch {}
  }, [filespaceId, loadUsage]);

  // What the server rendered — on first load, and again on each drive switch,
  // which is a server render too. Its first page goes into the cache (so the
  // listing effect below finds it and does not fetch), and its tree is the
  // tree. Declared before the effects that would otherwise fetch both.
  const treeFor = useRef(null);
  const keyRef = useRef(currentKey);
  keyRef.current = currentKey;
  // Back from a file brings the router's copy of this page's first render
  // with it; the listing restored from returnSlot (every page loaded) is
  // newer than that, and stays.
  const restoredKey = useRef(returned ? currentKey : null);
  useEffect(() => {
    if (!initial) return;
    setFolders(initial.folders || []);
    treeFor.current = initial.filespaceId;
    const taken = takenRenders.has(initial);
    takenRenders.add(initial);
    if (initial.key === restoredKey.current) { restoredKey.current = null; return; }
    if (taken) return;
    listingCache.set(initial.key, { files: initial.files, cursor: initial.cursor });
    // A server render of the listing already on screen (router.refresh) is
    // fresher than what is showing: take it.
    if (initial.key === keyRef.current) {
      ++requestRef.current;
      setFiles(initial.files || []);
      setCursor(initial.cursor || null);
      setLoading(false);
      setLoadingMore(false);
    }
  }, [initial]);

  useEffect(() => {
    if (treeFor.current === filespaceId) { loadUsage(); return; }
    loadFolders();
  }, [loadFolders, loadUsage, filespaceId]);

  useEffect(() => { prefetchLayouts(); }, []);

  // What this browser keeps, read after mount: the server cannot see
  // localStorage, and reading it during the first render would mismatch the
  // HTML it sent. Its cookie copies are what the server rendered from; these
  // may be newer, or all there is for a browser that has no cookie yet —
  // including the grid/list choice and list columns from before views,
  // which All files starts from until it has changes of its own.
  const restoredView = useRef(!!returned?.display);
  useEffect(() => {
    let nextLocal = null;
    let nextLegacy = null;
    try {
      const raw = localStorage.getItem(LOCAL_VIEWS_KEY);
      if (raw) nextLocal = parseLocalViews(raw);
    } catch {}
    try {
      const layoutWas = localStorage.getItem(VIEW_STORAGE_KEY);
      const colsWere = localStorage.getItem(COLUMNS_STORAGE_KEY);
      let fields;
      try { fields = colsWere ? JSON.parse(colsWere) : undefined; } catch {}
      nextLegacy = legacyView({ layout: layoutWas ? parseView(layoutWas) : undefined, fields });
    } catch {}
    try {
      const f = localStorage.getItem(FILTERS_STORAGE_KEY);
      if (f) {
        setFiltersOpen(f === 'open');
        setViewCookie(FILTERS_STORAGE_KEY, f);
      }
      const side = localStorage.getItem(SIDEBAR_STORAGE_KEY);
      if (side) {
        setSidebarOpen(side !== 'closed');
        setViewCookie(SIDEBAR_STORAGE_KEY, side);
      }
    } catch {}
    const L = nextLocal || initialLocal || {};
    const G = nextLegacy || initialLegacy;
    if (nextLocal) { setLocal(nextLocal); setViewCookie(LOCAL_VIEWS_KEY, localViewsCookie(nextLocal)); }
    if (nextLegacy) setLegacy(nextLegacy);
    // A built-in on screen takes this browser's settings for it, unless the
    // page is being put back as it was left (Back from a file).
    if (restoredView.current) return;
    const v = resolveView(first.viewId, { custom: initialViews, local: L, legacy: G });
    if (!v?.builtin) return;
    setSort((s) => (s === v.sort ? s : v.sort));
    setDisplay((d) => (JSON.stringify(d) === JSON.stringify(v.display) ? d : v.display));
  // Once, after mount.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const toggleFilters = (open = !filtersOpen) => {
    setFiltersOpen(open);
    try { localStorage.setItem(FILTERS_STORAGE_KEY, open ? 'open' : 'closed'); } catch {}
    setViewCookie(FILTERS_STORAGE_KEY, open ? 'open' : 'closed');
  };
  const toggleSidebar = () => {
    const open = !sidebarOpen;
    setSidebarOpen(open);
    try { localStorage.setItem(SIDEBAR_STORAGE_KEY, open ? 'open' : 'closed'); } catch {}
    setViewCookie(SIDEBAR_STORAGE_KEY, open ? 'open' : 'closed');
  };

  // ── Fields (the list's columns, the cards' and tiles' line) ─────────────
  // The view's `fields` are column keys (lib/list-columns.js); a metadata
  // field an admin removed, or one the flag hides, is left out.
  const available = useMemo(() => availableColumns(schema, { metadata: !!flags.metadata }), [schema, flags.metadata]);
  const columns = useMemo(() => resolveColumns(display.fields, available), [display.fields, available]);

  // ── Folder navigation ─────────────────────────────────────────────────────
  // Opening a folder pushes a history entry; a correction — the folder was
  // renamed or deleted under us — replaces the current one, so Back never
  // leads to a path that no longer exists. Pushed through window.history
  // rather than router.push: Next keeps useSearchParams in step with it and
  // skips a server round trip for what is only a change of folder.
  const navigate = useCallback((path, { replace = false } = {}) => {
    const next = cleanFolder(path);
    const params = new URLSearchParams(window.location.search);
    // Opening a folder leaves a collection for the folder.
    const leaving = params.has('collection');
    params.delete('collection');
    if (next) params.set('folder', next);
    else params.delete('folder');
    const qs = params.toString();
    const url = `${window.location.pathname}${qs ? `?${qs}` : ''}`;
    const cur = historyState();
    if (replace) {
      window.history.replaceState({ onyxDepth: cur.depth, onyxFrom: cur.from }, '', url);
      return;
    }
    if (next === folder && !leaving) return;
    window.history.pushState({ onyxDepth: cur.depth + 1, onyxFrom: folder }, '', url);
  }, [folder]);

  // Where the keyboard goes once the next listing is on screen: the first
  // item, after a folder is opened from the pane (double-click, Return, ⌘↓);
  // the folder we came out of — selected — after Back, as Finder does; the
  // item clicked in a column to the left, in the Column layout (`select`).
  const arrival = useRef(null);
  const folderNow = useRef(folder);
  folderNow.current = folder;
  const landedRef = useRef(null);
  landedRef.current = (key) => {
    const a = arrival.current;
    if (!a || (a.key && a.key !== key)) return;
    arrival.current = null;
    if (Date.now() - a.at > 5000) return;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const s = selRef.current;
      if (!s) return;
      if (a.from != null || a.select) {
        const k = a.select || folderKey(a.from);
        if (s.order.includes(k)) { s.setKeys([k], { anchor: k, focus: k }); s.focusItem(k); }
        return;
      }
      const first = s.order[0];
      if (first) s.focusItem(first, { scroll: false });
    }));
  };

  useEffect(() => {
    const onPop = () => { arrival.current = { key: null, from: folderNow.current, at: Date.now() }; };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Up a folder, landing on the one we left selected, as Back does.
  const goUp = useCallback(() => {
    if (!folder) return;
    const up = parentOf(folder);
    arrival.current = { key: listingKey({ filespaceId, folder: cleanFolder(up), query, kinds, sort, flat }), from: folder, at: Date.now() };
    navigate(up);
  }, [folder, navigate, filespaceId, query, kinds, sort, flat]);

  // Drop the selection whenever the result set changes underneath it.
  // Without this, switching folders with 40 files selected left "Trash 40"
  // acting on rows that were no longer on screen.
  // Only on a real change: not on mounting (the way back from a file puts
  // back what was selected), and not when an effect is merely run again.
  const listedAs = useRef(JSON.stringify([folder, query, kinds, filespaceId, flat, collectionId]));
  useEffect(() => {
    const now = JSON.stringify([folder, query, kinds, filespaceId, flat, collectionId]);
    if (now === listedAs.current) return;
    listedAs.current = now;
    setSelected(new Set());
  }, [folder, query, kinds, filespaceId, flat, collectionId, setSelected]);

  // What is listed follows what is asked for — a folder, a view's settings, a
  // search — once per change: a view sets several at once, and they land in
  // one render, so one request.
  useEffect(() => {
    const t = setTimeout(show, 0);
    return () => clearTimeout(t);
  }, [show]);

  // Infinite scroll. Observing a sentinel below the grid costs nothing while
  // it is off screen, and at 100k files a "load more" button would be a lot of
  // clicking. Re-created whenever the cursor changes so it always requests the
  // page after the one currently held.
  useEffect(() => {
    const el = sentinelRef.current;
    // Not while Select all loads them: a page asked for here calls it off.
    if (!el || !cursor || loading || loadingMore || selectingAll) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) fetchPage(cursor);
    // Two screens ahead, so the next page is in before the end is reached.
    }, { rootMargin: '200%' });
    io.observe(el);
    return () => io.disconnect();
  }, [cursor, loading, loadingMore, selectingAll, fetchPage]);

  // Facet counts come from the loaded rows, so they always describe what is
  // actually on screen rather than the whole bucket.
  // Only while the filter panel is open or a filter is applied: building them
  // walks every loaded row, and did on every change to any of them.
  const facetsShown = filtersOpen || hasAnyFacet(facets);
  const facetDefs = useMemo(() => (facetsShown ? buildFacets(files, schema) : NO_FACETS), [facetsShown, files, schema]);
  const visible = useMemo(
    () => (hasAnyFacet(facets) ? files.filter((f) => fileMatchesFacets(f, facets, schema)) : files),
    [files, facets, schema]
  );
  // What a filter hides is not left selected, or Delete would take it unseen.
  // Not through setSelected: nobody is selecting, so a Select all goes on.
  useEffect(() => {
    if (!hasAnyFacet(facets)) return;
    const shown = new Set(visible.map((f) => f.id));
    setSelectedIds((prev) => {
      const next = new Set([...prev].filter((id) => shown.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [visible, facets]);

  // The open folder's own subfolders, shown above its files so a folder can
  // be opened, dropped on and right-clicked from the main pane, not only from
  // the tree. Hidden while the listing is flattened or searched, or filtered
  // by metadata: those are a flat list across folders.
  const recursive = isRecursive({ flat, query });
  const showTiles = !recursive && !hasAnyFacet(facets) && !collectionId;
  const subfolders = useMemo(() => {
    const paths = new Set(folders.map((f) => f.folder));
    return folders.filter((f) => (paths.has(f.parent) ? f.parent : '') === folder);
  }, [folders, folder]);
  // The folders shown as items in the pane, selectable like the files.
  const itemFolders = useMemo(() => (showTiles ? subfolders : []), [showTiles, subfolders]);
  // What each folder holds, for its card: from the tree, which counts only
  // what the viewer may see.
  const summaries = useMemo(() => folderSummaries(folders), [folders]);

  const toggleFacet = (key, value) => {
    setFacets((prev) => {
      const cur = new Set(prev[key] || []);
      cur.has(value) ? cur.delete(value) : cur.add(value);
      const next = { ...prev };
      cur.size ? (next[key] = [...cur]) : delete next[key];
      return next;
    });
  };

  // ── Changing the view ─────────────────────────────────────────────────────
  // The view and the search are in the URL, replaced rather than pushed:
  // Back walks between folders, as it always has, and a view is kept while
  // it does. Our own history keys only, as in navigate().
  const replaceParams = useCallback((changes) => {
    const params = new URLSearchParams(window.location.search);
    for (const [k, v] of Object.entries(changes)) {
      if (v) params.set(k, v);
      else params.delete(k);
    }
    const qs = params.toString();
    const cur = historyState();
    window.history.replaceState({ onyxDepth: cur.depth, onyxFrom: cur.from }, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
  }, []);
  // Back and Forward restore an entry's URL as it was pushed; the view on
  // screen stays, so the URL is put back to say so.
  const viewNow = useRef({ viewId, query });
  viewNow.current = { viewId, query };
  useEffect(() => {
    const onPop = () => {
      const { viewId: v, query: q } = viewNow.current;
      const params = new URLSearchParams(window.location.search);
      const want = { view: v === DEFAULT_VIEW_ID ? null : v, q: q || null };
      if ((params.get('view') || null) !== want.view || (params.get('q') || null) !== want.q) replaceParams(want);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [replaceParams]);

  // A built-in's sort and display are kept in this browser (and a cookie,
  // for the server render); a saved view's wait for Save to view.
  const persistLocal = useCallback((next) => {
    setLocal(next);
    try { localStorage.setItem(LOCAL_VIEWS_KEY, JSON.stringify(next)); } catch {}
    setViewCookie(LOCAL_VIEWS_KEY, localViewsCookie(next));
  }, []);

  // The cursor is keyed to the sort column — it is the last row's value of
  // that column plus its id — so a cursor taken under one ordering selects a
  // meaningless slice under another. Dropping it here also unmounts the
  // infinite-scroll sentinel, which otherwise had a window to request the
  // next page of the OLD ordering before the refetch replaced the grid. The
  // same goes for a listing that flattens, or stops.
  // Only a change: the same sort picked again is no new listing, and a
  // cursor dropped for nothing would stop the scroll at the first page.
  const changeSort = (next) => {
    if (next === sort) return;
    setSort(next);
    setCursor(null);
    if (view.builtin) keepBuiltin(view.id, { sort: next, display });
  };
  // The morph in flight (changeDisplay), so a stale one cannot undo a newer.
  const morphRef = useRef(null);
  const changeDisplay = (patch) => {
    const next = normalizeDisplay({ ...display, ...patch }, display);
    const apply = () => {
      if ((next.flatten && next.layout !== 'column') !== flat) setCursor(null);
      setDisplay(next);
      if (view.builtin) keepBuiltin(view.id, { sort, display: next });
    };
    // A change of layout morphs: the page as it is and as it becomes,
    // crossfaded by a same-document view transition (two snapshots, one
    // frame of work) where the browser has them and nobody asked for less
    // motion. flushSync, so the new layout is in the DOM before the second
    // snapshot; data-morphing on the pane keeps the new listing's own
    // arrival (globals.css) out from under the crossfade. Anything else —
    // a field, the thumbnail fit — is applied plainly.
    const morph = next.layout !== display.layout
      && typeof document.startViewTransition === 'function'
      && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!morph) { apply(); return; }
    const pane = paneRef.current;
    pane?.setAttribute('data-morphing', '');
    // Only the latest morph takes the attribute off again: a second switch
    // skips the first transition, whose `finished` then settles at once —
    // before the second's update has run — and would otherwise bare the
    // listing the second one mounts.
    const token = (morphRef.current = {});
    const done = () => { if (morphRef.current === token) pane?.removeAttribute('data-morphing'); };
    let transition;
    try {
      transition = document.startViewTransition(() => flushSync(apply));
    } catch {
      done();
      apply();
      return;
    }
    transition.finished.finally(done);
  };
  // The grid/list choice and columns from before views are All files'
  // starting point only until it is changed here: from then on its own
  // settings are the whole of it — including when they are the defaults,
  // which keep no entry (withLocalView), and would otherwise let the old
  // choice back in on the next load.
  const forgetLegacy = () => {
    if (!legacy) return;
    setLegacy(null);
    try { localStorage.removeItem(VIEW_STORAGE_KEY); localStorage.removeItem(COLUMNS_STORAGE_KEY); } catch {}
    clearViewCookie(VIEW_STORAGE_KEY);
  };
  const keepBuiltin = (id, settings) => {
    if (id === DEFAULT_VIEW_ID) forgetLegacy();
    persistLocal(withLocalView(local, id, settings));
  };
  // For callbacks memoized before this render (the new-field dialog's).
  const changeDisplayRef = useRef(changeDisplay);
  changeDisplayRef.current = changeDisplay;
  const resetView = () => {
    if (!view.builtin) return;
    const { [view.id]: _, ...rest } = local;
    persistLocal(rest);
    if (view.id === DEFAULT_VIEW_ID) forgetLegacy();
    const v = resolveView(view.id);
    if (listingKey({ filespaceId, folder, query, kinds, sort: v.sort, flat: v.display.flatten && v.display.layout !== 'column' }) !== currentKey) setCursor(null);
    setSort(v.sort);
    setDisplay(v.display);
  };

  // Everything a view decides, at once: its filters, search, sort and
  // display. The folder stays; a new view is a new way of looking at it.
  const applyView = useCallback((id, { custom = customViews } = {}) => {
    const v = resolveView(id, { custom, local, legacy });
    if (!v) return;
    const st = stateFromView(v);
    const nextFlat = st.display.flatten && st.display.layout !== 'column';
    if (listingKey({ filespaceId, folder, query: st.query, kinds: st.kinds, sort: st.sort, flat: nextFlat }) !== currentKey) setCursor(null);
    setViewId(v.id);
    setKinds(st.kinds);
    setFacets(flags.metadata ? st.facets : {});
    setQuery(st.query);
    setSort(st.sort);
    setDisplay(st.display);
    replaceParams({ view: v.id === DEFAULT_VIEW_ID ? null : v.id, q: st.query || null });
  }, [customViews, local, legacy, replaceParams, flags.metadata, filespaceId, folder, currentKey]);

  // The search, from the top bar's palette ("Filter this view by …") or the
  // chip that shows it. Part of the view on screen, and in the URL.
  const applyQuery = useCallback((q) => {
    const next = String(q || '').trim().slice(0, 200);
    if (next !== query) setCursor(null);
    setQuery(next);
    replaceParams({ q: next || null });
  }, [replaceParams, query]);

  // The page's settings, as a view's (lib/views.js): what Save current view
  // keeps, and what a saved view is compared with to know it has changed.
  const current = useMemo(() => viewSettings({ kinds, facets, query, sort, display }), [kinds, facets, query, sort, display]);
  const dirty = !view.builtin && !sameSettings(view, current);
  const offeredViews = useMemo(() => viewsForDrive(customViews, filespaceId), [customViews, filespaceId]);
  // Another drive is a server render of this same component, which keeps its
  // state: the view the server rendered for it is put on screen, with its
  // search (none, unless the link had one) — not the last drive's view,
  // which may be kept for that drive alone. The server's first page for it
  // is already cached under the key these make (the `initial` effect).
  const driveWas = useRef(filespaceId);
  useEffect(() => {
    if (driveWas.current === filespaceId) return;
    driveWas.current = filespaceId;
    const v = initialViewDef || resolveView(DEFAULT_VIEW_ID, { local, legacy });
    const st = stateFromView(v);
    setCustomViews(initialViews);
    setViewId(v.id);
    setKinds(st.kinds);
    setFacets(flags.metadata ? st.facets : {});
    setQuery(initialQuery || st.query);
    setSort(st.sort);
    setDisplay(st.display);
  // Only on a drive switch: a refresh of this drive re-renders these too.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filespaceId]);

  // A link to a view that is not this person's — someone else's, one since
  // deleted, or kept for a drive they have left — rendered All files (the
  // server's fallback); the URL is put right, and they are told why.
  useEffect(() => {
    const asked = searchParams.get('view');
    if (!asked || asked === first.viewId || returned) return;
    replaceParams({ view: first.viewId === DEFAULT_VIEW_ID ? null : first.viewId });
    toast.error('That view is not one you can open here, so this is All files.');
  // Once, for the link the page was opened with.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const driveNames = useMemo(() => new Map(drives.map((d) => [d.id, d.name])), [drives]);

  const viewRequest = async (url, method, body) => {
    try {
      const r = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      const data = await r.json().catch(() => ({}));
      return r.ok ? { data } : { error: data.error || `The view could not be saved (HTTP ${r.status}).` };
    } catch {
      return { error: 'Could not reach the server. Check the connection and try again.' };
    }
  };
  const saveViewAs = async (name, driveId) => {
    const { data, error: problem } = await viewRequest('/api/views', 'POST', { name, driveId, ...current });
    if (problem) return problem;
    const next = [...customViews, data.view];
    setCustomViews(next);
    setViewId(data.view.id);
    replaceParams({ view: data.view.id });
    setSavingView(false);
    toast.success(`Saved “${data.view.name}”. It is in Select view, here and in the Mac app.`);
    return null;
  };
  const saveViewChanges = async () => {
    const { data, error: problem } = await viewRequest(`/api/views/${encodeURIComponent(view.id)}`, 'PATCH', current);
    if (problem) { toast.error(problem); return; }
    setCustomViews((prev) => prev.map((v) => (v.id === data.view.id ? data.view : v)));
    toast.success(`Saved the changes to “${data.view.name}”.`);
  };
  const revertView = () => applyView(view.id);
  const renameView = async (v, name) => {
    const { data, error: problem } = await viewRequest(`/api/views/${encodeURIComponent(v.id)}`, 'PATCH', { name });
    if (problem) return problem;
    setCustomViews((prev) => prev.map((x) => (x.id === v.id ? data.view : x)));
    return null;
  };
  const rescopeView = async (v, driveId) => {
    const { data, error: problem } = await viewRequest(`/api/views/${encodeURIComponent(v.id)}`, 'PATCH', { driveId });
    if (problem) return problem;
    const next = customViews.map((x) => (x.id === v.id ? data.view : x));
    setCustomViews(next);
    // Kept for another drive: not offered here any more.
    if (v.id === viewId && driveId && driveId !== filespaceId) applyView(DEFAULT_VIEW_ID, { custom: next });
    return null;
  };
  const deleteView = async (v) => {
    const { error: problem } = await viewRequest(`/api/views/${encodeURIComponent(v.id)}`, 'DELETE');
    if (problem) return problem;
    const next = customViews.filter((x) => x.id !== v.id);
    setCustomViews(next);
    if (v.id === viewId) applyView(DEFAULT_VIEW_ID, { custom: next });
    toast.success(`Deleted the view “${v.name}”.`);
    return null;
  };

  // ── Upload ────────────────────────────────────────────────────────────────
  // A queue, a few files at a time (lib/upload-client.js). Each file goes
  // straight to the bucket with a presigned PUT or a multipart upload, then is
  // recorded; the grid refreshes as files land and once more when the queue
  // is empty, along with the folder tree a folder upload may have grown.
  const live = useRef({});
  live.current = { filespaceId, refresh, loadFolders, toast };
  const settled = useRef({ done: 0, error: 0 });
  const refreshTimer = useRef(null);
  const [queue] = useState(() => createUploadQueue({
    run: async (item, opts) => {
      // The transfer code (and the thumbnail, filmstrip and probe code it
      // uses) is loaded with the first upload, not with the page.
      const { uploadOne } = await import('@/lib/upload-client');
      const row = await uploadOne(item.file, {
        folder: item.folder,
        filespaceId: live.current.filespaceId,
        resumeId: item.resumeId,
        ...opts,
        // A file is recorded without waiting long for its previews; one that
        // lands afterwards comes here, onto its tile if it is on screen.
        onPreview: (f) => setFiles((prev) => prev.map((x) => (x.id === f.id ? mergeBackfilled(x, f) : x))),
      });
      // New tiles appear while the rest of the batch is still going, a
      // refresh every second or so rather than one per file.
      refreshTimer.current ||= setTimeout(() => { refreshTimer.current = null; live.current.refresh(); }, 1200);
      return row;
    },
    onChange: setUploadSnap,
    onSettled: (snap) => {
      const { refresh: reload, loadFolders: reloadFolders, toast: t } = live.current;
      // Counts since the last time the queue went quiet; a retry that fails
      // again moves nothing.
      const done = Math.max(0, snap.counts.done - settled.current.done);
      const failed = Math.max(0, snap.counts.error - settled.current.error);
      settled.current = { done: snap.counts.done, error: snap.counts.error };
      if (!done && !failed) return;
      clearTimeout(refreshTimer.current);
      refreshTimer.current = null;
      reload();
      reloadFolders();
      if (failed > 0) {
        const first = snap.items.find((i) => i.status === 'error')?.error;
        t.error(failed === 1 && !done ? first : `${failed} of ${done + failed} uploads failed. ${first}`);
      } else {
        t.success(`${done} file${done === 1 ? '' : 's'} uploaded.`);
      }
    },
  }));

  // Leaving mid-upload loses the rest of the queue; say so.
  useEffect(() => {
    if (!uploadSnap?.running) return;
    const warn = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [uploadSnap?.running]);

  // In Onyx for Mac, the app hears while files are going up, and stays out
  // of App Nap meanwhile: with its window closed they would slow to a crawl.
  const tellMac = mac.uploading;
  useEffect(() => {
    if (!uploadSnap?.running) return undefined;
    tellMac(true);
    return () => tellMac(false);
  // Only as the queue starts and stops: `mac` is new each render, what it calls is not.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uploadSnap?.running]);

  // `entries` are [{ file, dir }]; `dir` is relative to the current folder, so
  // a dropped folder keeps its structure beneath wherever it was dropped.
  // Entries without a file are the empty directories of a dropped tree; they
  // become empty folders rather than vanishing.
  const enqueue = useCallback((entries, base = folder) => {
    const withFiles = entries.filter((e) => e.file);
    const empty = entries.filter((e) => !e.file);
    if (withFiles.length) queue.add(withFiles.map(({ file, dir }) => ({ file, folder: joinFolder(base, dir) })));
    if (empty.length) {
      (async () => {
        for (const { dir } of empty) {
          await fetch('/api/files/folders', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: joinFolder(base, dir), filespaceId: filespaceId || undefined, ensure: true }),
          }).catch(() => {});
        }
        loadFolders();
      })();
    }
  }, [queue, folder, filespaceId, loadFolders]);

  const isFileDrag = (e) => [...(e.dataTransfer?.types || [])].includes('Files');

  const onDragEnter = (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  };
  const onDragLeave = (e) => {
    if (!isFileDrag(e)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (!dragDepth.current) setDragging(false);
  };

  const onDrop = (e) => {
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    // A move let go on the page of a folder it sprang open, anywhere but
    // on a folder of its own, goes into that folder — as a drop in a Finder
    // window does (DragPreview).
    const into = paneDrop();
    if (into != null) { onTreeDrop(into, e); return; }
    if (!e.dataTransfer?.files?.length) return;
    if (!canWrite) { toast.error('Your role can view files here but not upload them.'); return; }
    // Taken synchronously: the DataTransfer is emptied once this returns.
    filesFromDrop(e.dataTransfer).then(enqueue, (err) => toast.error(`Could not read the dropped files: ${err.message}`));
  };

  const trashSelected = () => removeFiles([...selected]);

  // Put trashed files back (POST /api/files/trash/restore), in the route's
  // batches: the Undo after a delete, and a folder's "Restore files". The
  // listing is read again after, so each comes back where — and as what —
  // the server put it (beside a newer file that took its name, say).
  const restoreFromTrash = async (ids) => {
    let back = 0;
    let failed = 0;
    for (let i = 0; i < ids.length; i += RESTORE_BATCH) {
      const r = await fetch('/api/files/trash/restore', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: ids.slice(i, i + RESTORE_BATCH) }),
      }).catch(() => null);
      const body = await r?.json().catch(() => ({}));
      if (!r?.ok) { failed += Math.min(RESTORE_BATCH, ids.length - i); continue; }
      back += (body.restored || []).filter((x) => x.restored).length;
      failed += (body.failed || []).length;
    }
    load();
    loadFolders();
    if (failed) toast.error(`${failed} of ${ids.length} could not be restored. They are still in Trash.`);
    else toast.success(`Restored ${back} file${back === 1 ? '' : 's'}.`);
  };

  // The deletes themselves, once they are agreed to — removeFiles' and a
  // selection's with folders in it (deleteItemsUI). Gone from the page at
  // once, rather than when the last answer is in: a large selection on a
  // slow line still takes a moment, and nothing here needs to wait for it.
  // One that could not be removed is back with the caller's reload, which
  // says how many. → { failed, undoable, why }: undoable is only what the
  // server says is in the trash — never a file it deleted for good, whatever
  // this page took the flag to be — and `why` its reason for the failed ones.
  const runFileDeletes = async (ids) => {
    const n = ids.length;
    const one = n === 1 ? files.find((f) => f.id === ids[0]) : null;
    const gone = new Set(ids);
    setFiles((prev) => prev.filter((f) => !gone.has(f.id)));
    listingCache.clear();
    setSelected((s) => { const next = new Set(s); ids.forEach((id) => next.delete(id)); return next; });
    // The server decides trash-vs-purge from its own flag state.
    const task = startActivity({
      title: `Removing ${one ? `“${one.name}”` : `${n.toLocaleString()} files`}`,
      done: 0, total: n, detail: countOf(0, n, 'files'),
    });
    let finished = 0;
    // To the trash in batches, one request each, when that is what this page
    // promised: turned off since it was opened, the server refuses and nothing
    // is deleted. With the trash off, or on a server from before the batches
    // (405), each file is deleted by itself.
    if (flags.trash) {
      const undoable = [];
      let failed = 0;
      let why = '';
      let batched = true;
      for (let i = 0; i < n; i += TRASH_BATCH) {
        const batch = ids.slice(i, i + TRASH_BATCH);
        const send = () => fetch('/api/files/trash', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: batch }),
        }).catch(() => null);
        // No answer is asked for once more: the batch may well have gone.
        const r = await send() || await send();
        if (i === 0 && r?.status === 405) { batched = false; break; }
        const d = await r?.json().catch(() => null);
        if (r?.ok && d) { undoable.push(...d.trashed); failed += d.refused.length; } else { failed += batch.length; if (d?.error) why = ` ${d.error}`; }
        finished = Math.min(n, i + TRASH_BATCH);
        task.update({ done: finished, detail: countOf(finished, n, 'files') });
      }
      if (batched) { task.end(); return { failed, undoable, why }; }
    }
    const results = await Promise.all(ids.map((id) => fetch(`/api/files/${id}`, { method: 'DELETE' }).catch(() => null).then(async (r) => {
      finished++;
      task.update({ done: finished, detail: countOf(finished, n, 'files') });
      return { id, ok: !!r?.ok, trashed: r?.ok ? (await r.json().catch(() => ({}))).trashed === true : false };
    })));
    task.end();
    return {
      failed: results.filter((r) => !r.ok).length,
      undoable: results.filter((r) => r.ok && r.trashed).map((r) => r.id),
      why: '',
    };
  };

  // Remove files by id: the selection, or one file from its context menu.
  const removeFiles = async (ids) => {
    if (!ids.length) return;
    const n = ids.length;
    const one = n === 1 ? files.find((f) => f.id === ids[0]) : null;
    const ok = await confirm({
      title: flags.trash
        ? `Move ${one ? `“${one.name}”` : `${n} files`} to Trash?`
        : `Permanently delete ${one ? `“${one.name}”` : `${n} files`}?`,
      body: flags.trash
        ? `You can restore ${one ? 'it' : 'them'} from Trash for ${TRASH_RETENTION_DAYS} days.`
        : 'This cannot be undone.',
      confirmLabel: flags.trash ? 'Move to Trash' : 'Delete',
      destructive: !flags.trash,
    });
    if (!ok) return;
    const { failed, undoable, why } = await runFileDeletes(ids);
    load();
    loadFolders();
    const undo = undoable.length ? { action: { label: 'Undo', onClick: () => restoreFromTrash(undoable) } } : undefined;
    if (failed) toast.error(`${failed} of ${n} could not be removed.${why}`, undo);
    else if (undo) toast.success(`${one ? `“${one.name}”` : `${n} files`} moved to Trash.`, undo);
    else toast.success(`${n} file${n === 1 ? '' : 's'} deleted.`);
  };

  // ── Folders ───────────────────────────────────────────────────────────────
  // Create, rename, move and delete go through /api/files/folders, which
  // moves the stored objects too (keys encode the folder) and either does all
  // of a rename or none of it. Dialogs are in-app: usePrompt, useConfirm and
  // the folder picker.
  const fsBody = filespaceId || undefined;
  const fsQuery = filespaceId ? `&filespace=${encodeURIComponent(filespaceId)}` : '';

  const newFolder = async (parent = folder) => {
    const created = await prompt({
      title: 'New folder',
      label: parent ? `Name (inside ${parent})` : 'Name',
      placeholder: 'Untitled folder',
      confirmLabel: 'Create',
      validate: folderNameProblem,
      submit: async (name) => {
        const r = await fetch('/api/files/folders', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: joinFolder(parent, name), filespaceId: fsBody }),
        });
        return r.ok ? null : (await r.json().catch(() => ({}))).error || `Could not create the folder (HTTP ${r.status}).`;
      },
    });
    if (created == null) return;
    await loadFolders();
    // Stay in the folder that is open, as Finder does: the new one is
    // selected where it now shows, not opened. (Made inside another folder,
    // it is not in this pane, and nothing here moves.)
    const k = folderKey(joinFolder(parent, created));
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const s = selRef.current;
      if (s?.order.includes(k)) { s.setKeys([k], { anchor: k, focus: k }); s.focusItem(k); }
    }));
    toast.success(`Folder “${created}” created.`);
  };

  // A folder renamed, moved or deleted here takes its stars with it on the
  // server (app/api/files/folders); the sidebar's copy does the same.
  const here = filespaceId || '';
  const followStars = (from, to) => setStars((prev) => prev
    .map((s) => (s.driveId === here && isWithin(s.folder, from) ? { ...s, folder: to == null ? null : rebase(s.folder, from, to) } : s))
    .filter((s, i, all) => s.folder != null && all.findIndex((t) => t.driveId === s.driveId && t.folder === s.folder) === i));

  // After a folder moves, anything that pointed into it follows.
  const followFolder = (from, to) => {
    followStars(from, to);
    if (isWithin(folder, from)) navigate(rebase(folder, from, to), { replace: true });
    load();
    loadFolders();
  };

  const describeRename = (res) => {
    const notes = [];
    if (res.outside) notes.push(`${res.outside} file${res.outside === 1 ? '' : 's'} from another filespace stayed at the old path.`);
    if (res.leftovers) notes.push(`${res.leftovers} old cop${res.leftovers === 1 ? 'y' : 'ies'} could not be removed from storage.`);
    return notes.join(' ');
  };

  // A folder rename or move, in as many calls as it takes: for a big folder
  // the route copies what it can in one call and answers 202 `more`, and the
  // next call carries on from the copies already made (app/api/files/folders
  // PATCH, `resumable`). Each call streams its steps as it goes (`progress`,
  // lib/ndjson.js) to onProgress({ phase, done, total }). A call cut off
  // part-way is made again — its copies were noted, so none is made twice —
  // unless it had got as far as the rename itself: then only tidying was
  // left, and the move is done. Resolves { ok, status, body } for the answer.
  const patchFolder = async (payload, onProgress) => {
    let cuts = 0;
    for (let round = 0; round < 200; round++) {
      if (cuts) await new Promise((wake) => setTimeout(wake, 1000 * cuts));
      let r;
      try {
        r = await fetch('/api/files/folders', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...payload, filespaceId: fsBody, resumable: true, progress: true }),
        });
      } catch {
        if (++cuts <= 3) continue;
        return { ok: false, status: 0, body: { error: 'Could not reach Onyx. Check the connection, then try again: the move carries on where it stopped.' } };
      }
      if (!isNdjson(r)) {
        const body = await r.json().catch(() => ({}));
        return { ok: r.ok, status: r.status, body };
      }
      let renamed = false;
      const answer = await readNdjson(r, (line) => {
        if (line.phase === 'tidy') renamed = true;
        onProgress?.(line);
      });
      if (!answer) {
        if (renamed) return { ok: true, status: 200, body: { from: payload.from, to: payload.to } };
        if (++cuts <= 3) continue;
        return { ok: false, status: 504, body: { error: 'The move keeps being cut off. Try again: it carries on where it stopped.' } };
      }
      const { status, body = {} } = answer;
      if (status === 202 && body.more) {
        cuts = 0;
        onProgress?.({ phase: 'copy', done: body.copied, total: body.total });
        continue;
      }
      return { ok: status >= 200 && status < 300, status, body };
    }
    return { ok: false, status: 504, body: { error: 'The folder is taking too long to move. Try again: it carries on where it stopped.' } };
  };

  // A folder move or rename in the activity panel (lib/activity.js): the
  // step it is on, and how far the copying — the part that takes the time —
  // has got. `step` is patchFolder's onProgress.
  const folderTask = (title) => {
    const task = startActivity({ title, detail: 'Starting…' });
    let copying = null;
    return {
      step: ({ phase, done, total }) => {
        if (phase === 'check') task.update({ detail: `Checking ${countOf(done, total, 'files')}`, done: copying?.done ?? null, total: copying?.total ?? null });
        else if (phase === 'copy') { copying = { done, total }; task.update({ detail: `Copying ${countOf(done, total, 'files')}`, done, total }); }
        else if (phase === 'catalog') task.update({ detail: 'Updating the library…', done: 1, total: 1 });
        else if (phase === 'tidy') task.update({ detail: `Removing the originals · ${countOf(done, total)}`, done: 1, total: 1 });
      },
      end: () => task.end(),
    };
  };

  // Files the library doesn't list are already where the folder is going
  // (409 `occupied`) — most likely left by an earlier move of it that
  // stopped before it finished. Whether to replace them is the person's call.
  const replaceOccupied = (body) => confirm({
    title: `Replace ${body.occupied === 1 ? 'a file' : `${body.occupied.toLocaleString()} files`} already in “${baseName(body.to)}”?`,
    body: `${body.occupied === 1 ? 'A file is' : `${body.occupied.toLocaleString()} files are`} already stored at “${body.to}” but not in the library — most likely left there by an earlier move of this folder that didn't finish. Replacing ${body.occupied === 1 ? 'it' : 'them'} with the files being moved finishes the move.`,
    confirmLabel: 'Replace and move',
  });

  const renameFolderUI = async (path) => {
    let result = null;
    let occupied = null;
    const name = await prompt({
      title: 'Rename folder',
      label: 'Name',
      value: baseName(path),
      confirmLabel: 'Rename',
      validate: folderNameProblem,
      submit: async (next) => {
        if (next === baseName(path)) return null;
        const task = folderTask(`Renaming “${baseName(path)}” to “${next}”`);
        const { ok, status, body } = await patchFolder({ from: path, to: joinFolder(parentOf(path), next) }, task.step).finally(task.end);
        // Asked once this dialog has closed.
        if (body.code === 'occupied') { occupied = body; return null; }
        if (!ok) return body.error || `Could not rename the folder (HTTP ${status}).`;
        result = body;
        return null;
      },
    });
    if (name == null) return;
    if (occupied) {
      if (!(await replaceOccupied(occupied))) return;
      const task = folderTask(`Renaming “${baseName(path)}” to “${name}”`);
      const { ok, status, body } = await patchFolder({ from: path, to: occupied.to, replace: true }, task.step).finally(task.end);
      if (!ok) { toast.error(body.error || `Could not rename the folder (HTTP ${status}).`); return; }
      result = body;
    }
    if (!result) return;
    followFolder(path, result.to);
    const note = describeRename(result);
    note ? toast.error(`Renamed to “${name}”. ${note}`) : toast.success(`Renamed to “${name}”.`);
  };

  // One folder's move into `dest`, asking first about anything already
  // stored where it is going (replaceOccupied) — the move itself, for
  // moveFolderTo and a selection's (moveItems), which reload and say how it
  // went once for everything they moved. → { ok, to, body, error }, with
  // `declined` when they kept what was there and nothing moved.
  const runFolderMove = async (path, dest) => {
    const to = joinFolder(dest, baseName(path));
    const where = dest || rootName;
    const run = (extra) => {
      const task = folderTask(`Moving “${baseName(path)}” to ${where}`);
      return patchFolder({ from: path, to, ...extra }, task.step).finally(task.end);
    };
    let { ok, status, body } = await run();
    if (body.code === 'occupied') {
      if (!(await replaceOccupied(body))) return { ok: false, declined: true, to, body };
      ({ ok, status, body } = await run({ replace: true }));
    }
    return { ok, to, body, error: ok ? null : body.error || `Could not move the folder (HTTP ${status}).` };
  };

  const moveFolderTo = async (path, dest) => {
    const to = joinFolder(dest, baseName(path));
    if (to === path || isWithin(dest, path)) return;
    const where = dest || rootName;
    const { ok, body, error, declined } = await runFolderMove(path, dest);
    if (declined) return;
    if (!ok) { toast.error(error); return; }
    followFolder(path, to);
    const note = describeRename(body);
    note ? toast.error(`Moved “${baseName(path)}” to ${where}. ${note}`) : toast.success(`Moved “${baseName(path)}” to ${where}.`);
  };

  const moveFolderUI = async (path) => {
    const dest = await pick({ title: `Move “${baseName(path)}”`, folders, exclude: path, current: parentOf(path), rootName });
    if (dest != null) await moveFolderTo(path, dest);
  };

  // What a delete of the folder would take, as its confirmation states it
  // (GET ?summary=). → { ok, sum } or { ok: false, error }.
  const folderSummary = async (path) => {
    const r = await fetch(`/api/files/folders?summary=${encodeURIComponent(path)}${fsQuery}`).catch(() => null);
    if (!r) return { ok: false, error: 'Could not reach Onyx.' };
    const sum = await r.json().catch(() => ({}));
    return r.ok ? { ok: true, sum } : { ok: false, error: sum.error || `Could not read the folder (HTTP ${r.status}).` };
  };

  // One folder's delete, once it is agreed to: the server trashes a batch per
  // call and says whether there is more. `total` is how many files the
  // summary said it holds, for the activity panel's count. → { deleted,
  // failed, error, trashedIds } — the folder stays when anything failed.
  const runFolderDelete = async (path, total = 0) => {
    let deleted = 0;
    let failed = 0;
    let lastError = null;
    const trashedIds = [];
    const task = startActivity({
      title: `Deleting “${baseName(path)}”`,
      ...(total ? { done: 0, total, detail: countOf(0, total, 'files') } : {}),
    });
    try {
      for (let round = 0; round < 1000; round++) {
        const d = await fetch(`/api/files/folders?name=${encodeURIComponent(path)}${fsQuery}${flags.trash ? '&expect=trash' : ''}`, { method: 'DELETE' }).catch(() => null);
        if (!d) { lastError = 'Could not reach Onyx.'; break; }
        const body = await d.json().catch(() => ({}));
        if (!d.ok) { lastError = body.error || `HTTP ${d.status}`; break; }
        deleted += body.deleted || 0;
        if (Array.isArray(body.trashedIds)) trashedIds.push(...body.trashedIds);
        failed = body.failed || 0;
        lastError = body.error;
        if (total) task.update({ done: Math.min(deleted, total), detail: countOf(Math.min(deleted, total), total, 'files') });
        if (!body.more || !body.deleted) break;
      }
    } finally {
      task.end();
    }
    return { deleted, failed, error: lastError || null, trashedIds };
  };

  const deleteFolderUI = async (path) => {
    const read = await folderSummary(path);
    if (!read.ok) { toast.error(read.error); return; }
    const { sum } = read;
    const parts = [];
    if (sum.files) parts.push(`${sum.files} file${sum.files === 1 ? '' : 's'}`);
    if (sum.folders) parts.push(`${sum.folders} subfolder${sum.folders === 1 ? '' : 's'}`);
    const inside = parts.length ? parts.join(' and ') : null;
    const ok = await confirm({
      title: `Delete “${baseName(path)}”?`,
      body: [
        inside
          ? (flags.trash
            ? `It holds ${inside}. The files go to Trash, where you can restore them for ${TRASH_RETENTION_DAYS} days; the folder’s own tags, notes and stars are not kept.`
            : `It holds ${inside}, which will be permanently deleted. This cannot be undone.`)
          : 'The folder is empty.',
        sum.outside ? `${sum.outside} file${sum.outside === 1 ? '' : 's'} from another filespace at this path will stay.` : '',
      ].filter(Boolean).join(' '),
      confirmLabel: 'Delete folder',
    });
    if (!ok) return;
    const { deleted, failed, error: lastError, trashedIds } = await runFolderDelete(path, sum.files || 0);
    if (!failed && !lastError) followStars(path, null);
    if (isWithin(folder, path) && !failed && !lastError) navigate(parentOf(path), { replace: true });
    load();
    loadFolders();
    if (failed || (lastError && !deleted)) toast.error(`${failed ? `${failed} file${failed === 1 ? '' : 's'} could not be removed, so the folder stays.` : ''} ${lastError || ''}`.trim());
    else {
      // Not "Undo": the files come back, and the folder with them, but not
      // its own tags, notes or stars, which went with its rows.
      toast.success(`Deleted “${baseName(path)}”${deleted ? ` and moved ${deleted} file${deleted === 1 ? '' : 's'} to Trash` : ''}.`, trashedIds.length
        ? { action: { label: 'Restore files', onClick: () => restoreFromTrash(trashedIds) } }
        : undefined);
    }
  };

  // Move files one request each, a few at a time: PATCH /api/files/[id]
  // moves the object and the row together and refuses to do half. The moves
  // themselves, for moveFiles and a selection's with folders (moveItems):
  // those already in `dest` are left out. → { tried, failed, catalogOnly,
  // firstError }.
  const runFileMoves = async (ids, dest) => {
    const list = ids.filter((id) => files.find((f) => f.id === id)?.folder !== dest);
    if (!list.length) return { tried: 0, failed: 0, catalogOnly: 0, firstError: null };
    let failed = 0;
    let catalogOnly = 0;
    let firstError = null;
    // A big move takes a while — each file is a copy and a delete in the
    // bucket — so it shows how far along it is (lib/activity.js).
    const one = list.length === 1 ? files.find((f) => f.id === list[0]) : null;
    const task = startActivity({
      title: `Moving ${one ? `“${one.name}”` : `${list.length.toLocaleString()} files`} to ${dest || rootName}`,
      done: 0, total: list.length, detail: countOf(0, list.length, 'files'),
    });
    let finished = 0;
    try {
      await mapLimit(list, MOVE_PARALLEL, async (id) => {
        try {
          const r = await fetch(`/api/files/${id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ folder: dest, filespaceId: fsBody }),
          }).catch(() => null);
          if (!r) { failed++; firstError ||= 'Could not reach Onyx.'; return; }
          const body = await r.json().catch(() => ({}));
          if (!r.ok) { failed++; firstError ||= body.error || `HTTP ${r.status}`; }
          else if (body.objectMoved === false) catalogOnly++;
        } finally {
          finished++;
          task.update({ done: finished, detail: countOf(finished, list.length, 'files') });
        }
      });
    } finally {
      task.end();
    }
    return { tried: list.length, failed, catalogOnly, firstError };
  };

  // A stored file the move could not take along stays where it is, though
  // the library now lists it in `where` (objectMoved: false).
  const catalogOnlyWords = (n) => `${n} stored file${n === 1 ? '' : 's'} could not be moved from here: open its filespace to move it.`;

  const moveFiles = async (ids, dest) => {
    const { tried, failed, catalogOnly, firstError } = await runFileMoves(ids, dest);
    if (!tried) return;
    setSelected(new Set());
    load();
    loadFolders();
    const n = tried - failed;
    const where = dest || rootName;
    if (failed) toast.error(`${failed} of ${tried} could not be moved. ${firstError}`);
    else if (catalogOnly) toast.error(`Moved ${n} to ${where}, but ${catalogOnlyWords(catalogOnly)}`);
    else toast.success(`Moved ${n} file${n === 1 ? '' : 's'} to ${where}.`);
  };

  const moveSelectedUI = () => moveFilesUI([...selected]);

  const moveFilesUI = async (ids) => {
    const n = ids.length;
    if (!n) return;
    const one = n === 1 ? files.find((f) => f.id === ids[0]) : null;
    const dest = await pick({ title: one ? `Move “${one.name}”` : `Move ${n} files`, folders, current: one ? one.folder || '' : folder || '', rootName });
    if (dest != null) await moveFiles(ids, dest);
  };

  // ── A selection with folders in it ────────────────────────────────────────
  // Several folders, or folders and files, picked in the pane: Move and
  // Delete act on all of it at once. Each folder still goes through the
  // route a single folder takes (PATCH and DELETE /api/files/folders, which
  // keep a drive's boundary and take a folder's stars along), one after
  // another: each is a resumable copy that may stop to ask about what is
  // already where it is going, and two of those at once would be a muddle.
  // The files go as a selection of files does. One confirmation, one word
  // on how it went, and the selection is let go of. The arithmetic is
  // lib/bulk-items.js. A single item goes the way it always has.

  // A server's error as a sentence of the toast, whether or not it ended one.
  const asSentence = (s) => (/[.!?…]$/.test(s) ? s : `${s}.`);

  // Folders and files into `dest` together: Move… on a selection, or a drag of one.
  const moveItems = async (paths, ids, dest) => {
    const where = dest || rootName;
    const plan = planMove(paths, dest);
    // Refused whole, as a drop on one of them is (the picker never offers it).
    if (plan.into.length) { toast.error(`“${baseName(plan.into[0])}” cannot go into itself.`); return; }
    let moved = 0;
    const problems = [];
    for (const path of plan.move) {
      const r = await runFolderMove(path, dest);
      if (r.declined) continue;
      if (!r.ok) { problems.push(asSentence(`“${baseName(path)}” could not be moved: ${r.error}`)); continue; }
      moved++;
      followStars(path, r.to);
      if (isWithin(folder, path)) navigate(rebase(folder, path, r.to), { replace: true });
      const note = describeRename(r.body);
      if (note) problems.push(note);
    }
    const f = ids.length ? await runFileMoves(ids, dest) : { tried: 0, failed: 0, catalogOnly: 0, firstError: null };
    if (f.failed) problems.push(asSentence(`${f.failed} of ${f.tried} files could not be moved: ${f.firstError}`));
    if (f.catalogOnly) problems.push(catalogOnlyWords(f.catalogOnly));
    sel.clear();
    load();
    loadFolders();
    const done = movedWords({ folders: [moved, plan.move.length], files: [f.tried - f.failed, f.tried] }, where);
    const said = [done, ...problems].filter(Boolean).join(' ');
    if (!said) return;
    problems.length ? toast.error(said) : toast.success(said);
  };

  const moveItemsUI = async (paths, ids) => {
    if (paths.length === 1 && !ids.length) { await moveFolderUI(paths[0]); return; }
    if (!paths.length) { await moveFilesUI(ids); return; }
    const dest = await pick({
      title: `Move ${describeItems({ folders: paths.length, files: ids.length }, { exact: true })}`,
      folders, exclude: paths, current: folder || '', rootName,
    });
    if (dest != null) await moveItems(paths, ids, dest);
  };

  const deleteItemsUI = async (paths, ids) => {
    if (paths.length === 1 && !ids.length) { await deleteFolderUI(paths[0]); return; }
    if (!paths.length) { await removeFiles(ids); return; }
    const tops = outermostFolders(paths);
    // What each would take, asked of them together: they are only reads.
    const reads = await mapLimit(tops, SUMMARY_PARALLEL, folderSummary);
    const refused = reads.findIndex((r) => !r.ok);
    if (refused >= 0) { toast.error(asSentence(`Nothing was deleted. “${baseName(tops[refused])}”: ${reads[refused].error}`)); return; }
    const sums = reads.map((r) => r.sum);
    const words = deleteWords({
      folders: tops.length, files: ids.length, inside: sumSummaries(sums), trash: !!flags.trash, days: TRASH_RETENTION_DAYS,
    });
    const ok = await confirm({ ...words, destructive: !flags.trash });
    if (!ok) return;
    let gone = 0;
    let removed = 0;
    const problems = [];
    const trashed = [];
    for (const [i, path] of tops.entries()) {
      const r = await runFolderDelete(path, sums[i].files || 0);
      removed += r.deleted;
      trashed.push(...r.trashedIds);
      if (r.failed || r.error) {
        problems.push(r.failed
          ? `In “${baseName(path)}”, ${r.failed} file${r.failed === 1 ? '' : 's'} could not be removed, so the folder stays.`
          : asSentence(`“${baseName(path)}” could not be deleted: ${r.error}`));
        continue;
      }
      gone++;
      followStars(path, null);
      if (isWithin(folder, path)) navigate(parentOf(path), { replace: true });
    }
    if (ids.length) {
      const d = await runFileDeletes(ids);
      removed += ids.length - d.failed;
      trashed.push(...d.undoable);
      if (d.failed) problems.push(`${d.failed} of ${ids.length} files could not be removed.${d.why}`);
    }
    sel.clear();
    load();
    loadFolders();
    const done = deletedWords({ folders: [gone, tops.length], files: removed, trash: trashed.length > 0 });
    const said = [done, ...problems].filter(Boolean).join(' ');
    // Not "Undo": the files come back, and their folders with them, but not
    // the folders' own tags, notes or stars, which went with their rows.
    const restore = trashed.length ? { action: { label: 'Restore files', onClick: () => restoreFromTrash(trashed) } } : undefined;
    problems.length ? toast.error(said, restore) : toast.success(said, restore);
  };

  // Renames the stored object too when it can (PATCH moves the key), so a
  // mounted drive shows the same name as the web.
  const renameFileUI = async (f) => {
    let saved = null;
    const name = await prompt({
      title: 'Rename file',
      label: 'Name',
      value: f.name,
      selectStem: true,
      confirmLabel: 'Rename',
      validate: fileNameProblem,
      submit: async (next) => {
        if (next === f.name) return null;
        const r = await fetch(`/api/files/${f.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: next, filespaceId: fsBody }),
        });
        const body = await r.json().catch(() => ({}));
        if (!r.ok) return body.error === 'No access' ? 'You can view this file but not rename it.' : body.error || `Could not rename the file (HTTP ${r.status}).`;
        saved = body;
        return null;
      },
    });
    if (name == null || !saved) return;
    // Keep the signed URLs the grid already has; the PATCH row is unsigned.
    setFiles((prev) => prev.map((x) => (x.id === f.id ? { ...x, name: saved.file?.name || name, storageKey: saved.file?.storageKey ?? x.storageKey } : x)));
    dropListings();
    if (saved.objectMoved === false) toast.error(`Renamed to “${name}” here; the stored file keeps its old name. Open its filespace to rename it there too.`);
    else toast.success(`Renamed to “${name}”.`);
  };

  // Same-origin, so the route's redirect to a signed attachment URL saves the
  // file instead of opening it.
  const downloadFile = (f) => {
    const a = document.createElement('a');
    a.href = `/api/files/${f.id}/download`;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  // Regenerate thumbnail: every preview of one file drawn again from its
  // original, in this browser (lib/thumbnail-regen.js, loaded when first
  // used), then folded into its tile. Once at a time per file.
  const redrawingRef = useRef(new Set());
  const regenerateThumbnail = async (f) => {
    if (redrawingRef.current.has(f.id)) return;
    redrawingRef.current.add(f.id);
    const task = startActivity({ title: `Redrawing the thumbnail of “${f.name}”` });
    try {
      const { redrawThumbnail, mergeRedrawn } = await import('@/lib/thumbnail-regen');
      const row = await redrawThumbnail(f);
      setFiles((prev) => prev.map((x) => (x.id === row.id ? mergeRedrawn(x, row) : x)));
      listingCache.clear();
      toast.success(`Redrew the thumbnail of “${f.name}”.`);
    } catch (e) {
      toast.error(e?.message || 'Could not redraw the thumbnail.');
    } finally {
      task.end();
      redrawingRef.current.delete(f.id);
    }
  };

  // A card drag carries the whole selection when the card is part of it, and
  // says so: dragging a hundred files under the image of one reads as
  // dragging one — the picture that follows the pointer is a stack with a
  // count (DragPreview). A card outside the selection is selected on its own
  // and dragged alone, as in Finder. Stable, reading the selection through a
  // ref, so the memoized cards are not re-rendered for it.
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  // The folders of the selection go too (DRAG_ITEMS), beside the files.
  const onDragFile = useCallback((e, key) => {
    const id = parseKey(key)?.id;
    const all = filesRef.current;
    const f = all.find((x) => String(x.id) === id);
    if (!f) return;
    const cur = selectedRef.current;
    const ids = cur.has(f.id) ? [...cur] : [f.id];
    const paths = cur.has(f.id) ? [...(selRef.current?.selectedFolders || [])] : [];
    if (!cur.has(f.id)) selRef.current?.setKeys([key]);
    const count = ids.length + paths.length;
    e.dataTransfer.setData(DRAG_FILES, JSON.stringify(ids));
    if (paths.length) e.dataTransfer.setData(DRAG_ITEMS, JSON.stringify({ folders: paths, files: ids }));
    e.dataTransfer.setData('text/plain', count === 1 ? f.name : paths.length ? `${count} items` : `${count} files`);
    e.dataTransfer.effectAllowed = 'move';
    const moving = new Set(ids);
    beginDrag(e, { kind: 'files', ids, paths, rows: all.filter((x) => moving.has(x.id)), label: kindLabel });
  }, []);

  // A folder item's drag, by the same rule as a card's: one that is part of
  // the selection carries all of it — its other folders and its files — and
  // one outside it is selected on its own and dragged alone.
  const onDragFolder = useCallback((e, key) => {
    const path = parseKey(key)?.id;
    const s = selRef.current;
    if (!path || !s) return;
    if (!s.keys.has(key)) {
      s.setKeys([key]);
      startFolderDrag(e, path);
      return;
    }
    const { files: fset, folders: dset } = splitKeys(s.keys);
    const ids = [...fset];
    const moving = new Set(ids);
    // The grabbed folder first: the chip shows its name.
    startFolderDrag(e, path, {
      paths: [path, ...[...dset].filter((p) => p !== path)],
      ids,
      rows: filesRef.current.filter((x) => moving.has(String(x.id))),
    });
  }, []);

  // Something dropped on a folder in the tree: files or folders from inside
  // the library move there — a selection's together (DRAG_ITEMS); files
  // from the desktop upload into it.
  const onTreeDrop = (target, e) => {
    const dt = e.dataTransfer;
    const types = [...(dt?.types || [])];
    if (types.includes(DRAG_ITEMS)) {
      let items = null;
      try { items = JSON.parse(dt.getData(DRAG_ITEMS)); } catch {}
      const paths = Array.isArray(items?.folders) ? items.folders.filter((p) => typeof p === 'string' && p) : [];
      const ids = Array.isArray(items?.files) ? items.files.filter((id) => typeof id === 'string' && id) : [];
      if (paths.length) moveItems(paths, ids, target);
      else if (ids.length) moveFiles(ids, target);
    } else if (types.includes(DRAG_FILES)) {
      let ids = [];
      try { ids = JSON.parse(dt.getData(DRAG_FILES)); } catch {}
      if (ids.length) moveFiles(ids, target);
    } else if (types.includes(DRAG_FOLDER)) {
      const path = dt.getData(DRAG_FOLDER);
      if (path) moveFolderTo(path, target);
    } else if (types.includes('Files') && dt.files?.length) {
      filesFromDrop(dt).then((entries) => enqueue(entries, target), (err) => toast.error(`Could not read the dropped files: ${err.message}`));
    }
  };

  // ── Context menus ─────────────────────────────────────────────────────────
  // One handler for the whole page: the target is found from data attributes
  // (data-file-id on a card, data-folder on a folder), so the grid, the
  // folder tiles and the tree need no menu plumbing of their own. Inputs and
  // links keep the browser's menu, as does anything outside the file area.
  // Select all means the whole folder, not the hundred rows loaded so far:
  // the rest are fetched first (up to SELECT_ALL_CAP), so a select-all and a
  // drag moves everything in it. A filter narrows it as it does the grid.
  const selectAll = async () => {
    // While a folder loads, the rows on screen may still be the last one's.
    if (loading || selectingAll) return;
    let rows = files;
    let after = cursor;
    if (after) {
      const token = requestRef.current;
      const sets = selectionSets.current;
      // The listing or the selection changed under us.
      const calledOff = () => token !== requestRef.current || sets !== selectionSets.current;
      setSelectingAll(true);
      try {
        while (after && rows.length < SELECT_ALL_CAP) {
          const page = await fetchListing({ filespaceId, folder, query, kinds, sort, flat, collection: collectionId }, after, Math.min(SELECT_ALL_PAGE, SELECT_ALL_CAP - rows.length));
          if (calledOff()) return;
          rows = [...rows, ...page.files];
          after = page.cursor;
        }
      } catch (e) {
        if (calledOff()) return;
        toast.error(`Could not load the rest of this folder: ${e.message}`);
      } finally {
        // Called off by a selection, this is off already, or on for a newer run.
        if (sets === selectionSets.current) setSelectingAll(false);
      }
      // A page the scroll had asked for would add its files a second time.
      if (loadingMore) { ++requestRef.current; setLoadingMore(false); }
      setFiles(rows);
      setCursor(after);
    }
    const pick = hasAnyFacet(facets) ? rows.filter((f) => fileMatchesFacets(f, facets, schema)) : rows;
    // Every folder shown too, as Finder's ⌘A does, and the selection's
    // Move and Delete take them along. Those shown now: a filter put on
    // since hides them.
    sel.setKeys([...itemFoldersRef.current.map((f) => folderKey(f.folder)), ...pick.map((f) => fileKey(f.id))]);
    if (after) toast.success(`Selected the first ${pick.length.toLocaleString()}. Move them, then select all again for the rest.`);
  };

  // ── Get info ──────────────────────────────────────────────────────────────
  // From what the page already holds: the loaded rows and the folder tree.
  const infoForFiles = (ids) => {
    const list = files.filter((f) => ids.includes(f.id));
    if (list.length === 1) setInfo({ type: 'file', file: list[0] });
    else if (list.length) setInfo({ type: 'files', files: list });
  };
  const infoForFolder = (path) => setInfo({
    type: 'folder', path, stats: folderStats(folders, path), canOpen: path !== folder,
  });
  // Several folders, and any files picked with them: what they hold in all.
  const infoForItems = (paths, ids) => {
    const stats = outermostFolders(paths).map((p) => folderStats(folders, p));
    setInfo({
      type: 'items',
      folders: paths,
      files: files.filter((f) => ids.includes(f.id)),
      total: stats.reduce((n, s) => n + s.total, 0),
      nested: stats.reduce((n, s) => n + s.nested, 0),
    });
  };
  // ⌘I, the toolbar's and the palette's Get info: what is selected — files,
  // folders or both — else the file with focus, else the open folder.
  const infoForSelection = (focused = null) => {
    const paths = [...sel.selectedFolders];
    const ids = [...selected];
    if (paths.length === 1 && !ids.length) infoForFolder(paths[0]);
    else if (paths.length) infoForItems(paths, ids);
    else if (ids.length) infoForFiles(ids);
    else if (focused) infoForFiles([focused]);
    else infoForFolder(folder);
  };

  // Keeping offline, in the Mac app. A file or folder that a kept folder
  // already keeps says so instead of offering to keep it: letting go of it
  // alone would change nothing, since it goes with the folder.
  const fileOfflineItem = (f) => {
    const words = fileKeptWords(f);
    if (words) return { label: words, disabled: true };
    return mac.pinned.has(f.id)
      ? { label: 'Remove offline copy', onSelect: () => mac.unpinFiles([f.id], filespaceId) }
      : { label: 'Keep offline on this Mac', onSelect: () => mac.pinFiles([f.id], filespaceId) };
  };
  const filesOfflineItem = (ids) => {
    const byId = new Map(files.map((x) => [x.id, x]));
    // Those a folder keeps are its to let go of; only the rest are changed.
    const own = ids.filter((id) => !(byId.has(id) && fileKeptWords(byId.get(id))));
    if (!own.length) return { label: 'Kept offline with their folders', disabled: true };
    const toKeep = own.filter((id) => !mac.pinned.has(id));
    return toKeep.length
      ? { label: `Keep ${toKeep.length} ${toKeep.length === 1 ? 'file' : 'files'} offline on this Mac`, onSelect: () => mac.pinFiles(toKeep, filespaceId) }
      : { label: `Remove ${own.length} offline ${own.length === 1 ? 'copy' : 'copies'}`, onSelect: () => mac.unpinFiles(own, filespaceId) };
  };
  const folderOfflineItem = (path) => {
    const { kept, by } = marks?.folder(path) || { kept: false, by: null };
    if (kept && by !== path) return { label: keptWith(by, rootName), disabled: true };
    return kept
      ? { label: 'Remove offline copies', onSelect: () => mac.pinFolder(path, filespaceId, false) }
      : { label: 'Keep folder offline on this Mac', onSelect: () => mac.pinFolder(path, filespaceId, true) };
  };
  // Several folders and files: keeps what is not kept yet, or — when all of
  // it is — lets go of it all. As for one, a folder or file that a kept
  // folder above it keeps is that folder's to let go of, and is left alone.
  const itemsOfflineItem = (paths, ids) => {
    const byId = new Map(files.map((x) => [x.id, x]));
    const ownFolders = paths.filter((p) => { const m = marks?.folder(p); return !m?.kept || m.by === p; });
    const ownFiles = ids.filter((id) => !(byId.has(id) && fileKeptWords(byId.get(id))));
    if (!ownFolders.length && !ownFiles.length) return { label: 'Kept offline with their folders', disabled: true };
    const keepFolders = ownFolders.filter((p) => !marks?.folder(p).kept);
    const keepFiles = ownFiles.filter((id) => !mac.pinned.has(id));
    if (keepFolders.length || keepFiles.length) {
      return {
        label: `Keep ${describeItems({ folders: keepFolders.length, files: keepFiles.length })} offline on this Mac`,
        onSelect: () => {
          keepFolders.forEach((p) => mac.pinFolder(p, filespaceId, true));
          if (keepFiles.length) mac.pinFiles(keepFiles, filespaceId);
        },
      };
    }
    return {
      label: 'Remove offline copies',
      onSelect: () => {
        ownFolders.forEach((p) => mac.pinFolder(p, filespaceId, false));
        if (ownFiles.length) mac.unpinFiles(ownFiles, filespaceId);
      },
    };
  };

  // Per file, the server's word on what may be done to it (./can-for.js):
  // a Member is not offered Rename on a colleague's file the route refuses.
  // `selNow` is the selection the menu acts on: what was selected, or — for
  // a right-click outside it — the clicked item alone (menuFor).
  const fileMenu = (f, selNow = selected) => {
    const many = selNow.has(f.id) && selNow.size > 1 ? [...selNow] : null;
    if (many) {
      const canMove = canForSome(many, files, 'edit', { canWrite });
      const canDelete = canForSome(many, files, 'delete', { canWrite });
      return [
        { heading: `${many.length} files selected` },
        { label: `Quick Look ${many.length} items`, hint: 'Space', onSelect: () => quickLook(fileKey(f.id)) },
        { label: 'Get info', hint: `${modKey()}I`, onSelect: () => infoForFiles(many) },
        mac.inApp && filesOfflineItem(many),
        canMove && { label: `Move ${many.length} files…`, onSelect: () => moveFilesUI(many) },
        { label: 'Clear selection', onSelect: () => sel.clear() },
        canDelete && '-',
        canDelete && { label: `Delete ${many.length} files…`, danger: true, onSelect: () => removeFiles(many) },
      ];
    }
    const can = canFor(f, { canWrite });
    return [
      { heading: f.name },
      { label: 'Open', hint: 'Return', onSelect: () => openFile(f) },
      { label: 'Quick Look', hint: 'Space', onSelect: () => quickLook(fileKey(f.id)) },
      { label: 'Get info', hint: `${modKey()}I`, onSelect: () => infoForFiles([f.id]) },
      { label: 'Download', onSelect: () => downloadFile(f) },
      downloadAs.offers(f) && { label: 'Download as…', onSelect: () => downloadAs.open(f) },
      // In the Mac app only: a copy on this Mac that opens without a connection.
      mac.inApp && fileOfflineItem(f),
      // The flag is the role's (the page computed it); the route checks both
      // it and write access to this file again.
      flags.shares && can.share && { label: 'Share…', onSelect: () => setSharing(f) },
      can.edit && '-',
      can.edit && { label: 'Rename…', onSelect: () => renameFileUI(f) },
      can.edit && { label: 'Move…', onSelect: () => moveFilesUI([f.id]) },
      can.edit && coverChangeable(f) && { label: 'Change cover…', onSelect: () => setCovering(f) },
      can.edit && redrawOffered(f, { decodes: probedNow() }) && { label: 'Regenerate thumbnail', onSelect: () => regenerateThumbnail(f) },
      { label: selNow.has(f.id) ? 'Deselect' : 'Select', hint: '⇧Space', onSelect: () => toggleSelect(f) },
      can.delete && '-',
      can.delete && { label: 'Delete…', danger: true, onSelect: () => removeFiles([f.id]) },
    ];
  };

  // A folder's links: offered where its other changes are (`canWrite`), as a
  // file's are where it may be changed, with the `shares` flag as this role
  // sees it. The route decides again — the drive's editors and owners, or a
  // folder grant, and the link kinds.
  const folderShareItem = (path) => path && flags.shares && canWrite && { label: 'Share…', onSelect: () => setSharingFolder(path) };

  const folderMenu = (path) => [
    { heading: baseName(path) },
    { label: 'Open', hint: 'Return', onSelect: () => navigate(path) },
    itemFolders.some((f) => f.folder === path) && { label: 'Quick Look', hint: 'Space', onSelect: () => quickLook(folderKey(path)) },
    { label: 'Get info', onSelect: () => infoForFolder(path) },
    canWrite && { label: 'Tags and metadata…', onSelect: () => setTaggingFolder(path) },
    isStarred(path)
      ? { label: 'Remove from Starred', onSelect: () => setStar({ driveId: filespaceId || '', folder: path }, false) }
      : { label: 'Add to Starred', onSelect: () => setStar({ driveId: filespaceId || '', folder: path }, true) },
    mac.inApp && folderOfflineItem(path),
    folderShareItem(path),
    canWrite && '-',
    canWrite && { label: 'New folder inside…', onSelect: () => newFolder(path) },
    canWrite && { label: 'Rename…', onSelect: () => renameFolderUI(path) },
    canWrite && { label: 'Move…', onSelect: () => moveFolderUI(path) },
    canWrite && '-',
    canWrite && { label: 'Delete folder…', danger: true, onSelect: () => deleteFolderUI(path) },
  ];

  // The menu for a selection of more than one thing with a folder in it —
  // from a right-click on any of it, or the phone bar's More: what may be
  // done to all of it at once. What only makes sense for one — Open,
  // Rename, New folder inside, Share, Tags and metadata — is on a folder's
  // own menu. `key` is the item it was opened on, where Quick Look starts.
  const itemsMenu = (paths, ids, key = folderKey(paths[0])) => {
    const what = describeItems({ folders: paths.length, files: ids.length });
    const n = paths.length;
    const folderWords = n === 1 ? 'folder' : `${n} folders`;
    return [
      { heading: `${what} selected` },
      { label: `Quick Look ${paths.length + ids.length} items`, hint: 'Space', onSelect: () => quickLook(key) },
      { label: 'Get info', hint: `${modKey()}I`, onSelect: () => infoForItems(paths, ids) },
      paths.every(isStarred)
        ? { label: `Remove ${folderWords} from Starred`, onSelect: () => starFolders(paths, false) }
        : { label: `Add ${folderWords} to Starred`, onSelect: () => starFolders(paths.filter((p) => !isStarred(p)), true) },
      mac.inApp && itemsOfflineItem(paths, ids),
      canWrite && { label: `Move ${what}…`, onSelect: () => moveItemsUI(paths, ids) },
      { label: 'Clear selection', onSelect: () => sel.clear() },
      canWrite && '-',
      canWrite && { label: `Delete ${what}…`, danger: true, onSelect: () => deleteItemsUI(paths, ids) },
    ];
  };

  // The menu for empty space — anywhere on the page that is not a file, a
  // folder or a field. `at` is the folder it acts on: the open one, or the
  // root when it came from the "All files" crumb or tree row.
  const blankMenu = (at = folder) => [
    { heading: at || rootName },
    canWrite && { label: 'New folder…', onSelect: () => newFolder(at) },
    canWrite && { label: 'Upload files…', onSelect: () => inputRef.current?.click() },
    canWrite && { label: 'Upload folder…', onSelect: () => folderInputRef.current?.click() },
    canWrite && '-',
    { label: 'Get info', hint: at === folder ? `${modKey()}I` : undefined, onSelect: () => infoForFolder(at) },
    folderShareItem(at),
    at === folder && at && { label: 'Enclosing folder', hint: `${modKey()}↑`, onSelect: goUp },
    ...LAYOUT_CHOICES.filter((l) => l.key !== layout).map((l) => ({ label: `View as ${l.label}`, onSelect: () => changeDisplay({ layout: l.key }) })),
    flags.metadata && { label: filtersOpen ? 'Hide filters' : 'Show filters', onSelect: () => toggleFilters() },
    '-',
    { label: 'Select all', hint: `${modKey()}A`, disabled: !visible.length, onSelect: selectAll },
    (selected.size > 0 || sel.selectedFolders.size > 0) && { label: 'Clear selection', onSelect: () => sel.clear() },
    { label: 'Refresh', onSelect: () => { load(); loadFolders(); } },
  ];

  // ── Drives ────────────────────────────────────────────────────────────────
  // Each drive is a filespace: its own place in the bucket, its own members,
  // its own volume on the desktop. Opening one is a page change (the server
  // scopes the listing to it); making, renaming and deleting are admin
  // routes, and members are managed by admins and the drive's owners.
  const [drivePending, startDriveOpen] = useTransition();
  const [pendingDrive, setPendingDrive] = useState(null);
  // The view goes along — a built-in, or one of their own kept for
  // everywhere; one kept for this drive stays with it — and the search does
  // not: it was a search of here.
  const viewRef = useRef(view);
  viewRef.current = view;
  const openDrive = useCallback((id) => {
    setPendingDrive(id || '');
    const v = viewRef.current;
    const keep = v.id !== DEFAULT_VIEW_ID && (v.builtin || !v.driveId) ? v.id : null;
    const params = new URLSearchParams();
    if (id) params.set('filespace', id);
    if (keep) params.set('view', keep);
    const qs = params.toString();
    startDriveOpen(() => router.push(`/files${qs ? `?${qs}` : ''}`));
  }, [router]);
  const canManageDrive = (d) => isAdmin || d?.role === 'owner';
  // Where /files opens next time when there is no All files (app/files/page.js).
  useEffect(() => {
    if (!filespaceId) return;
    document.cookie = `${LAST_DRIVE_COOKIE}=${encodeURIComponent(filespaceId)}; path=/; max-age=31536000; samesite=lax`;
  }, [filespaceId]);

  // ── Starred folders ───────────────────────────────────────────────────────
  // Their shortcuts, in any drive, kept on the server (/api/stars) so the
  // Mac app's window has the same ones. The page renders with them; a change
  // shows at once and is put back if the server refuses it.
  const isStarred = (path) => stars.some((s) => s.driveId === (filespaceId || '') && s.folder === path);
  const setStar = useCallback(async (star, starred) => {
    const same = (s) => s.driveId === star.driveId && s.folder === star.folder;
    let before;
    setStars((prev) => {
      before = prev;
      if (starred) return prev.some(same) ? prev : [...prev, star];
      return prev.filter((s) => !same(s));
    });
    try {
      const res = await fetch('/api/stars', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...star, starred }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not change Starred.');
      setStars(data.stars);
      return true;
    } catch (e) {
      if (before) setStars(before);
      toast.error(e.message);
      return false;
    }
  }, [toast]);
  // Several folders here, one after another: each answer is the whole list,
  // so answers to calls made at once could each leave out the others' stars.
  // Stops at the first the server refuses (at the most one person keeps, say).
  const starFolders = async (paths, starred) => {
    for (const path of paths) {
      if (!(await setStar({ driveId: filespaceId || '', folder: path }, starred))) return;
    }
  };
  const openStar = useCallback((s) => {
    if (s.driveId === (filespaceId || '')) { navigate(s.folder); return; }
    setPendingDrive(s.driveId);
    const params = new URLSearchParams();
    if (s.driveId) params.set('filespace', s.driveId);
    params.set('folder', s.folder);
    startDriveOpen(() => router.push(`/files?${params}`));
  }, [filespaceId, navigate, router]);
  const unstar = useCallback((s) => setStar(s, false), [setStar]);

  // ── Collections ───────────────────────────────────────────────────────────
  // The files that meet rules on their kind, tags and metadata — a folder's
  // count for the files inside it (lib/collections.js). Shared with everyone
  // who can open the drive. The sidebar lists every one this person can see:
  // the drive on screen's first, then each other drive's under its name, so
  // none seems gone for being made elsewhere; and, to whoever may tidy them,
  // the ones made in All files while there is none (`stranded`). Opening one
  // lists its files from the whole drive, through the same listing (GET
  // /api/files?collection=), so search, sort, the layouts and everything a
  // file can do work as in a folder.
  const [collections, showCollections] = useState(() => heldCollections.get(viewer) || initialCollections || []);
  // Whether this mount's list is this render's own, fresh from the server:
  // the first page of a document. Then there is nothing to ask again.
  const [ownList] = useState(() => !heldCollections.get(viewer) && Array.isArray(initialCollections));
  const setCollections = useCallback(
    (next) => showCollections((was) => heldCollections.set(typeof next === 'function' ? next(was) : next, viewer)),
    [viewer],
  );
  useEffect(() => {
    if (!heldCollections.get(viewer) && ownList) heldCollections.set(collections, viewer);
  // Once, as this document's first mount found it.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [editingCollection, setEditingCollection] = useState(null); // { collection } | { driveId }
  const [strandedOf, setStrandedOf] = useState(null);
  const collectionGroups = useMemo(() => {
    const here = filespaceId || '';
    const named = new Map(drives.map((d) => [d.id, d.name]));
    const others = new Map();
    for (const c of collections) {
      if (c.stranded || c.driveId === here) continue;
      if (!others.has(c.driveId)) others.set(c.driveId, []);
      others.get(c.driveId).push(c);
    }
    const stranded = collections.filter((c) => c.stranded);
    return [
      { key: 'here', title: null, collections: collections.filter((c) => !c.stranded && c.driveId === here) },
      ...[...others.entries()]
        .map(([id, list]) => ({ key: id || 'library', title: id ? named.get(id) || 'Another drive' : 'All files', collections: list }))
        .sort((a, b) => a.title.localeCompare(b.title)),
      ...(stranded.length ? [{ key: 'stranded', title: 'Not in a drive', stranded: true, collections: stranded }] : []),
    ];
  }, [collections, filespaceId, drives]);
  const activeCollection = collectionId ? collections.find((c) => c.id === collectionId) || null : null;
  // Making one takes the right to edit files here (the page says, as
  // POST /api/collections decides); the server checks it again.
  const canMakeCollections = canMakeCollectionsHere && flags.metadata !== false;
  // Only the newest answer counts, and one that failed changes nothing: a
  // list is kept whole, and a short one would read as deletions.
  const reloadCollections = useCallback(async () => {
    const mine = heldCollections.ask();
    const r = await fetch('/api/collections?stranded=1', { cache: 'no-store' }).catch(() => null);
    const data = r?.ok ? await r.json().catch(() => null) : null;
    if (heldCollections.newest(mine) && Array.isArray(data?.collections)) setCollections(data.collections);
  }, [setCollections]);
  // Kept current: asked again when the page mounts (Back from a file brings
  // the router's copy of an earlier render, whose list is never taken over
  // the one held) — not the first page of a document, whose list is fresh —
  // when another drive opens, and when the page comes back into view, after
  // a change on another device or by someone else.
  const skipAsking = useRef(ownList);
  useEffect(() => {
    if (skipAsking.current) { skipAsking.current = false; return; }
    reloadCollections();
  }, [filespaceId, reloadCollections]);
  useEffect(() => {
    let last = Date.now();
    const back = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < 30_000) return;
      last = Date.now();
      reloadCollections();
    };
    const restored = (e) => { if (e.persisted) { last = Date.now(); reloadCollections(); } };
    document.addEventListener('visibilitychange', back);
    window.addEventListener('focus', back);
    window.addEventListener('pageshow', restored);
    return () => {
      document.removeEventListener('visibilitychange', back);
      window.removeEventListener('focus', back);
      window.removeEventListener('pageshow', restored);
    };
  }, [reloadCollections]);
  const openCollection = useCallback((c) => {
    if (c.driveId !== (filespaceId || '')) {
      setPendingDrive(c.driveId);
      const params = new URLSearchParams();
      if (c.driveId) params.set('filespace', c.driveId);
      params.set('collection', c.id);
      startDriveOpen(() => router.push(`/files?${params}`));
      return;
    }
    const params = new URLSearchParams(window.location.search);
    if (params.get('collection') === c.id) return;
    params.delete('folder');
    params.set('collection', c.id);
    const cur = historyState();
    window.history.pushState({ onyxDepth: cur.depth + 1, onyxFrom: folder }, '', `${window.location.pathname}?${params}`);
  }, [filespaceId, folder, router]);
  const saveCollection = useCallback(async (body) => {
    const editing = editingCollection?.collection;
    const r = await fetch(editing ? `/api/collections/${encodeURIComponent(editing.id)}` : '/api/collections', {
      method: editing ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(editing ? body : { ...body, driveId: editingCollection?.driveId || '' }),
    }).catch(() => null);
    const data = r ? await r.json().catch(() => ({})) : {};
    if (!r?.ok) return data.error || 'Could not save the collection.';
    setEditingCollection(null);
    // On the list at once, as saved; the whole list follows.
    if (data.collection) setCollections((was) => [...was.filter((c) => c.id !== data.collection.id), data.collection]);
    await reloadCollections();
    if (editing) {
      if (collectionId === editing.id) load();
      toast.success(`Saved “${data.collection.name}”.`);
    } else {
      openCollection(data.collection);
    }
    return null;
  }, [editingCollection, reloadCollections, setCollections, collectionId, load, openCollection, toast]);
  const deleteCollectionUI = useCallback(async () => {
    const c = editingCollection?.collection;
    if (!c) return;
    const ok = await confirm({
      title: `Delete “${c.name}”?`,
      body: 'The collection goes for everyone who can see it. Its files stay where they are.',
      confirmLabel: 'Delete collection',
    });
    if (!ok) return;
    const r = await fetch(`/api/collections/${encodeURIComponent(c.id)}`, { method: 'DELETE' }).catch(() => null);
    if (!r?.ok) {
      toast.error((await r?.json().catch(() => ({})))?.error || 'Could not delete the collection.');
      // Refused for being changed or gone meanwhile: show how it stands now.
      reloadCollections();
      return;
    }
    setEditingCollection(null);
    await reloadCollections();
    if (collectionId === c.id) navigate('');
    toast.success(`Deleted “${c.name}”.`);
  }, [editingCollection, confirm, reloadCollections, collectionId, navigate, toast]);
  // One made in All files while there is none: into the drive on screen —
  // under a free name there when its own is taken — or deleted.
  const moveStranded = useCallback(async (c) => {
    const r = await fetch(`/api/collections/${encodeURIComponent(c.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ driveId: filespaceId }),
    }).catch(() => null);
    const data = r ? await r.json().catch(() => ({})) : {};
    if (!r?.ok) {
      toast.error(data.error || 'Could not move the collection.');
      // Moved or deleted meanwhile: show how it stands now.
      setStrandedOf(null);
      reloadCollections();
      return;
    }
    setStrandedOf(null);
    // In its drive at once, as moved; the whole list follows.
    setCollections((was) => was.map((x) => (x.id === data.collection.id ? data.collection : x)));
    await reloadCollections();
    toast.success(`Moved “${c.name}” into ${activeDrive?.name || 'this drive'}${data.renamed ? `, as “${data.collection.name}”` : ''}.`);
    openCollection(data.collection);
  }, [filespaceId, activeDrive, reloadCollections, setCollections, openCollection, toast]);
  const deleteStranded = useCallback(async (c) => {
    const ok = await confirm({
      title: `Delete “${c.name}”?`,
      body: 'The collection goes for everyone. Its files stay where they are.',
      confirmLabel: 'Delete collection',
    });
    if (!ok) return;
    const r = await fetch(`/api/collections/${encodeURIComponent(c.id)}`, { method: 'DELETE' }).catch(() => null);
    setStrandedOf(null);
    if (!r?.ok) {
      toast.error((await r?.json().catch(() => ({})))?.error || 'Could not delete the collection.');
      reloadCollections();
      return;
    }
    // Off the list at once; the whole list follows.
    setCollections((was) => was.filter((x) => x.id !== c.id));
    await reloadCollections();
    toast.success(`Deleted “${c.name}”.`);
  }, [confirm, reloadCollections, setCollections, toast]);

  // A folder's own tags and metadata, which its files inherit in collections.
  const [taggingFolder, setTaggingFolder] = useState(null);
  const saveFolderMeta = useCallback(async ({ tags, metadata }) => {
    const r = await fetch('/api/files/folders/meta', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder: taggingFolder, filespaceId: filespaceId || undefined, tags, metadata }),
    }).catch(() => null);
    const data = r ? await r.json().catch(() => ({})) : {};
    if (!r?.ok) return data.error || 'Could not save.';
    setTaggingFolder(null);
    loadFolders();
    if (collectionId) load();
    toast.success('Saved. Collections now count them for the files in it.');
    return null;
  }, [taggingFolder, filespaceId, loadFolders, collectionId, load, toast]);

  const infoForDrive = (d) => setInfo({
    type: 'drive', drive: d, usage: driveUsage[d.id] || null, canManage: canManageDrive(d), isAdmin,
  });

  const renameDrive = async (d) => {
    const renamed = await prompt({
      title: 'Rename drive',
      label: 'Name',
      value: d.name,
      confirmLabel: 'Rename',
      validate: (v) => (v.trim() ? null : 'Give the drive a name.'),
      submit: async (name) => {
        const r = await fetch('/api/admin/filespaces', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: d.id, name: name.trim() }),
        });
        return r.ok ? null : (await r.json().catch(() => ({}))).error || `Could not rename the drive (HTTP ${r.status}).`;
      },
    });
    if (renamed == null) return;
    router.refresh();
    toast.success(`Renamed to “${renamed.trim()}”.`);
  };

  // One confirm for this and Admin → Drives (DeleteDriveConfirm): it asks
  // the server what the drive holds and says what becomes of it.
  const deleteDrive = async (d) => {
    const done = await confirmDeleteDrive(d);
    if (!done) return;
    toast.success(`Deleted the drive “${d.name}”.`);
    if (d.id === filespaceId) openDrive('');
    router.refresh();
  };

  const driveMenu = (d) => [
    { heading: d.name },
    { label: 'Open', onSelect: () => openDrive(d.id) },
    { label: 'Get info', onSelect: () => infoForDrive(d) },
    mac.inApp && !mac.mounted.has(mac.scopeOf(d.id)) && { label: 'Show in Finder', onSelect: () => mac.showInFinder(d.id, d.name) },
    mac.inApp && (mac.folderPinned('', d.id)
      ? { label: 'Remove offline copies', onSelect: () => mac.pinFolder('', d.id, false) }
      : { label: 'Keep whole drive offline', onSelect: () => mac.pinFolder('', d.id, true) }),
    canManageDrive(d) && '-',
    canManageDrive(d) && { label: 'Members and permissions…', onSelect: () => setMembersOf(d) },
    isAdmin && { label: 'Rename…', onSelect: () => renameDrive(d) },
    isAdmin && { label: 'Bucket and keys…', onSelect: () => router.push(`/admin/drives/${encodeURIComponent(d.id)}#settings`) },
    isAdmin && '-',
    isAdmin && { label: 'Delete drive…', danger: true, onSelect: () => deleteDrive(d) },
  ];

  const libraryMenu = () => [
    { heading: 'All files' },
    { label: 'Open', onSelect: () => openDrive('') },
    isAdmin && '-',
    isAdmin && { label: 'New drive…', onSelect: () => setNewDrive(true) },
  ];

  // The ⌘K palette's actions for this page arrive as `onyx:command` events
  // (CommandPalette). Through a ref, like the page keys, so the listener is
  // added once and still acts on this render's folder and selection.
  const commands = useRef(null);
  commands.current = (name, detail = {}) => {
    if (name === 'new-folder' && canWrite) newFolder();
    else if (name === 'upload' && canWrite) inputRef.current?.click();
    else if (name === 'info') infoForSelection();
    else if (name === 'new-drive' && isAdmin) setNewDrive(true);
    // "Filter this view by …": the palette's search, as this listing's.
    else if (name === 'filter') applyQuery(detail.query);
    else if (name === 'view' && typeof detail.id === 'string') applyView(detail.id);
  };
  useEffect(() => {
    const on = (e) => commands.current?.(e.detail?.name, e.detail || {});
    window.addEventListener('onyx:command', on);
    return () => window.removeEventListener('onyx:command', on);
  }, []);
  // ⌘K's folder results, opened in place when they are in what is on
  // screen — this drive, or All files; another drive's the palette opens.
  const paletteFolder = useRef(null);
  paletteFolder.current = (e) => {
    if ((e.detail?.drive || '') !== (filespaceId || '') || typeof e.detail?.folder !== 'string') return;
    e.preventDefault();
    navigate(e.detail.folder);
  };
  useEffect(() => {
    const on = (e) => paletteFolder.current?.(e);
    window.addEventListener('onyx:navigate-folder', on);
    return () => window.removeEventListener('onyx:navigate-folder', on);
  }, []);

  // /files?new=drive — the palette's New drive from another page. Opens the
  // dialog once and takes the parameter back off, so a reload does not.
  useEffect(() => {
    if (searchParams.get('new') !== 'drive') return;
    if (isAdmin) setNewDrive(true);
    const params = new URLSearchParams(window.location.search);
    params.delete('new');
    const qs = params.toString();
    // Our keys only, as in navigate(), so Next brings useSearchParams along.
    const cur = historyState();
    window.history.replaceState({ onyxDepth: cur.depth, onyxFrom: cur.from }, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
  }, [searchParams, isAdmin]);

  // Fields, links and open menus keep the browser's own menu — copy, paste,
  // open in a new tab. Everything else on the page gets ours.
  const menuFor = (target) => {
    if (target?.closest?.('input, textarea, select, [contenteditable], a[href], .ctx-menu, .cell-pop, dialog')) return null;
    const card = target?.closest?.('[data-file-id]');
    if (card) {
      const f = files.find((x) => x.id === card.dataset.fileId);
      if (!f) return null;
      // A right-click on something outside the selection selects it alone
      // first, so the menu is about what is highlighted (Finder's rule) —
      // from the keys it answers with: the selection state is this render's.
      const keys = sel.ensureSelected(fileKey(f.id));
      const { files: ids, folders: paths } = splitKeys(keys);
      if (paths.size) return { el: card, items: itemsMenu([...paths], [...ids], fileKey(f.id)) };
      return { el: card, items: fileMenu(f, ids) };
    }
    const disk = target?.closest?.('[data-drive]');
    if (disk) {
      const d = drives.find((x) => x.id === disk.dataset.drive);
      return { el: disk, items: d ? driveMenu(d) : libraryMenu() };
    }
    const coll = target?.closest?.('[data-collection]');
    if (coll) {
      const c = collections.find((x) => x.id === coll.dataset.collection);
      if (c?.stranded) {
        return { el: coll, items: [{ heading: c.name }, { label: 'Move or delete…', onSelect: () => setStrandedOf(c) }] };
      }
      if (c) {
        return {
          el: coll,
          items: [
            { heading: c.name },
            { label: 'Open', onSelect: () => openCollection(c) },
            c.canEdit && { label: 'Edit…', onSelect: () => setEditingCollection({ collection: c }) },
          ],
        };
      }
    }
    const star = target?.closest?.('[data-star-drive]');
    if (star) {
      const s = { driveId: star.dataset.starDrive || '', folder: star.dataset.starFolder };
      return {
        el: star,
        items: [
          { heading: baseName(s.folder) },
          { label: 'Open', onSelect: () => openStar(s) },
          { label: 'Remove from Starred', onSelect: () => setStar(s, false) },
        ],
      };
    }
    const dir = target?.closest?.('[data-folder]');
    if (dir) {
      const path = dir.dataset.folder;
      // A folder item in the pane is selectable, and one of several selected
      // gets the selection's menu; the tree and the crumbs are not.
      if (path && dir.closest('.files-pane')) {
        const keys = sel.ensureSelected(folderKey(path));
        if (keys.size > 1) {
          const { files: ids, folders: paths } = splitKeys(keys);
          return { el: dir, items: itemsMenu([...paths], [...ids], folderKey(path)) };
        }
      }
      return { el: dir, items: path ? folderMenu(path) : blankMenu('') };
    }
    return { el: target?.closest?.('.files-pane') || target, items: blankMenu() };
  };

  // Page shortcuts, listed in the nav's Shortcuts dialog:
  //   ⌘↑ / Ctrl+↑ / Alt+↑  the enclosing folder, as in Finder. Back and
  //                        Forward (⌘[ ⌘], Alt+← →) are the browser's own,
  //                        now that folders are history.
  //   ⌘I / Ctrl+I          Get info: the selection, else the file with
  //                        focus, else the open folder.
  // Through a ref, so the listener is added once and still sees this
  // render's selection and folder.
  const pageKeys = useRef(null);
  pageKeys.current = (e) => {
    if (e.defaultPrevented || isTyping(e) || e.target?.closest?.('dialog')) return;
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === 'ArrowUp' && (mod || e.altKey) && !e.shiftKey) {
      if (!folder) return;
      e.preventDefault();
      goUp();
      return;
    }
    // Keys pressed with the focus on the page rather than on an item (after a
    // marquee, or a click on empty space) go to the selection's focus.
    const onPage = !e.target || e.target === document.body || e.target === document.documentElement
      || (e.target.closest?.('.files-main') && !e.target.closest('[data-file-id], [data-folder], a, button, [role="button"]'));
    if (onPage && !e.altKey && sel.bodyKey(e)) return;
    if (mod && !e.altKey && !e.shiftKey && (e.key === 'i' || e.key === 'I')) {
      e.preventDefault();
      infoForSelection(document.activeElement?.closest?.('[data-file-id]')?.dataset.fileId);
      return;
    }
    // ⌘A: every file in the folder, as in Finder — then drag any one of them
    // to move the lot. Esc lets go of a selection.
    if (mod && !e.altKey && !e.shiftKey && (e.key === 'a' || e.key === 'A')) {
      e.preventDefault();
      selectAll();
      return;
    }
    if (e.key === 'Escape' && (selected.size || sel.selectedFolders.size || selectingAll) && !e.target?.closest?.('.ctx-menu, .menu')) {
      sel.clear();
    }
  };
  useEffect(() => {
    const onKey = (e) => pageKeys.current?.(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // The menu key and Shift+F10 also fire a contextmenu event in most
  // browsers; opening from keydown and ignoring the echo keeps it to one.
  const keyOpened = useRef(0);
  const onContextMenu = (e) => {
    if (Date.now() - keyOpened.current < 400) { e.preventDefault(); return; }
    const m = menuFor(e.target);
    if (!m) return;
    e.preventDefault();
    // A keyboard-generated event carries no pointer position.
    if (!e.clientX && !e.clientY) openMenu({ anchor: m.el, returnFocus: document.activeElement }, m.items);
    else openMenu({ x: e.clientX, y: e.clientY }, m.items);
  };
  const onMenuKey = (e) => {
    if (!(e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) return;
    const m = menuFor(e.target);
    if (!m) return;
    e.preventDefault();
    keyOpened.current = Date.now();
    openMenu({ anchor: m.el, returnFocus: e.target }, m.items);
  };

  // Files from before thumbnails were made at upload get one when their tile
  // is seen by someone who may edit them, and files whose thumbnail is one of
  // the old small ones get a sharper one. See lib/thumbnail-client.js.
  // A thumbnail's smaller siblings are drawn from it the same way (never
  // from the original), and an image opened with no preview hands over the
  // original it fetched.
  const requestThumb = useMemo(() => (canWrite
    ? lazyThumbnailBackfill((f) => setFiles((prev) => prev.map((x) => (x.id === f.id ? mergeBackfilled(x, f) : x))))
    : null), [canWrite]);

  // ── Opening a file ────────────────────────────────────────────────────────
  // The page is drawn at once from what this one already holds: the row and
  // the picture on its tile go to the file page (lib/file-handoff.js), and an
  // opening shell with the file page's own geometry covers this one until
  // the server has answered (FileOpening). What was on screen here is kept
  // for ← Back (returnSlot).
  const [opening, setOpening] = useState(null);
  const [viewersReady, setViewersReady] = useState(() => !!viewers.QuickLook);
  const setViewersReadyRef = useRef(setViewersReady);
  useEffect(() => {
    if (viewersReady) return undefined;
    let live = true;
    let started = false;
    const load = () => {
      if (started) return;
      started = true;
      loadViewers().then(() => { if (live) setViewersReady(true); }, () => { started = false; });
    };
    const since = performance.now();
    let armed = false;
    let last = since;
    // A mouse moving arms the load without holding it back.
    const moved = (e) => { armed = true; if (e?.type !== 'pointermove' || e.pointerType === 'touch') last = performance.now(); };
    const pressed = (e) => { if (e.type === 'keydown' || e.pointerType !== 'touch') load(); else moved(); };
    const opts = { capture: true, passive: true };
    const MOVES = ['scroll', 'wheel', 'touchstart', 'pointermove'];
    MOVES.forEach((t) => window.addEventListener(t, moved, opts));
    window.addEventListener('pointerdown', pressed, opts);
    window.addEventListener('keydown', pressed, opts);
    const tick = setInterval(() => {
      const now = performance.now();
      if ((armed || now - since > VIEWERS_IDLE_MS) && now - last >= VIEWERS_REST_MS) load();
    }, 100);
    return () => {
      live = false;
      clearInterval(tick);
      MOVES.forEach((t) => window.removeEventListener(t, moved, opts));
      window.removeEventListener('pointerdown', pressed, opts);
      window.removeEventListener('keydown', pressed, opts);
    };
  }, [viewersReady]);
  const openFileImpl = useRef(null);
  openFileImpl.current = (f) => {
    if (!f?.id) return;
    const img = document.querySelector(`[data-file-id="${CSS.escape(String(f.id))}"] img`);
    const shown = img && img.complete && img.naturalWidth ? img.currentSrc || img.src : null;
    if (shown) markReady(shown);
    // The shell is drawn by code loaded after the page; a tap can come first.
    if (!viewers.FileOpening) loadViewers().then(() => setViewersReadyRef.current?.(true), () => {});
    // The pictures on screen, kept for ← Back.
    holdPictures([...document.querySelectorAll('.files-pane [data-file-id] img')].map((i) => i.currentSrc || i.src));
    setHandoff(f.id, { row: f, currentSrc: shown, natural: null });
    rememberReturn({ href: `${window.location.pathname}${window.location.search}`, listingKey: currentKey, fileId: f.id });
    // Kept anew when a rename has dropped it: Back would load its first page only.
    // Not as fresh, so Back asks again. Not while the listing loads, or after that
    // failed: these rows may be the last folder's.
    if (!listingCache.extend(currentKey, { files, cursor }) && !loading && !error) {
      listingCache.set(currentKey, { files, cursor, fresh: false });
    }
    // A tap opens rather than selects: it comes back unselected.
    returnSlot.save({
      filespaceId, folder, query, kinds, sort, facets, viewId, display, files, cursor, scrollY: window.scrollY, focusId: f.id,
      select: !isTouch(),
    });
    const top = document.querySelector('.topnav')?.getBoundingClientRect().bottom || 0;
    setOpening({ file: f, handoff: getHandoff(f.id), top: Math.max(0, Math.round(top)), at: Date.now() });
    router.push(`/files/${f.id}`);
  };
  const openFile = useCallback((f) => openFileImpl.current(f), []);

  // A navigation that never lands (the server erred, the network dropped)
  // must not leave the shell up: it goes after 8 s, or on Back.
  useEffect(() => {
    if (!opening) return undefined;
    const drop = () => setOpening(null);
    const t = setTimeout(() => { drop(); toast.error(`“${opening.file.name}” is taking a while to open.`); }, 8000);
    window.addEventListener('popstate', drop);
    return () => { clearTimeout(t); window.removeEventListener('popstate', drop); };
  }, [opening, toast]);

  const toggleSelect = useCallback((f) => {
    setSelected((s) => {
      const n = new Set(s);
      n.has(f.id) ? n.delete(f.id) : n.add(f.id);
      return n;
    });
  }, [setSelected]);

  const openFolderItem = useCallback((path) => {
    arrival.current = { key: listingKey({ filespaceId, folder: cleanFolder(path), query, kinds, sort, flat }), at: Date.now() };
    navigate(path);
  }, [navigate, filespaceId, query, kinds, sort, flat]);

  // The Column layout: a click in a column to the left opens that folder
  // with what was clicked selected, as Finder's columns do.
  const openColumnAt = useCallback((path, key) => {
    arrival.current = { key: listingKey({ filespaceId, folder: cleanFolder(path), query, kinds, sort, flat }), select: key, at: Date.now() };
    if (cleanFolder(path) === folder) {
      landedRef.current?.(arrival.current.key);
      return;
    }
    navigate(path);
  }, [navigate, filespaceId, query, kinds, sort, flat, folder]);
  // A column's files: the first page of that folder under the view's kinds
  // and sort — from the cache when it has them, into it when it does not.
  const loadColumn = useCallback(async (path) => {
    const params = { filespaceId, folder: path, query: '', kinds, sort, flat: false };
    const key = listingKey(params);
    const hit = listingCache.get(key);
    const data = hit || await fetchListing(params);
    if (!hit) listingCache.set(key, data);
    return { files: data.files || [], more: !!data.cursor };
  }, [filespaceId, kinds, sort]);
  const columnKey = useMemo(() => JSON.stringify([filespaceId, kinds, sort, generation]), [filespaceId, kinds, sort, generation]);
  const matchesFacets = useMemo(
    () => (hasAnyFacet(facets) ? (f) => fileMatchesFacets(f, facets, schema) : null),
    [facets, schema],
  );

  // Quick Look is opened through here (Space, the menus, the phone bar).
  const quickLookApi = useRef(null);
  const quickLookPending = useRef(null);
  const quickLook = useCallback((key) => {
    if (quickLookApi.current) { quickLookApi.current.open(key); return; }
    // Not loaded yet (the very first key press of the page): opened when it is.
    quickLookPending.current = key;
    loadViewers().then(() => setViewersReadyRef.current?.(true), () => {});
  }, []);

  // ── Selection ─────────────────────────────────────────────────────────────
  // Finder's model over the folders and files in the pane: a click selects,
  // a double-click or Return opens, arrows move the selection, ⇧ extends,
  // ⌘ toggles; on a touch screen a tap opens and a long-press selects.
  const sel = useSelectionModel({
    selected,
    setSelected,
    files: visible,
    folders: itemFolders,
    openFile,
    openFolder: openFolderItem,
    onQuickLook: quickLook,
  });
  const selRef = useRef(sel);
  selRef.current = sel;
  const mainRef = useRef(null);
  useLongPress(mainRef, { onLongPress: (key) => selRef.current.longPress(key) });
  const anySelected = selected.size + sel.selectedFolders.size;
  const prefetchFind = useCallback((id) => filesRef.current.find((f) => String(f.id) === id), []);

  // ── Quick Look ────────────────────────────────────────────────────────────
  // Space on an item (or the selection), from the rows already on the page.
  // Stepping with nothing else selected moves the selection with it, so
  // closing lands where it was looking; at the last loaded file it loads
  // the next page.
  const itemFoldersRef = useRef(itemFolders);
  itemFoldersRef.current = itemFolders;
  const findItem = useCallback((key) => {
    const p = parseKey(key);
    if (p?.type === 'file') return filesRef.current.find((f) => String(f.id) === p.id) || null;
    if (p?.type === 'folder') return itemFoldersRef.current.find((f) => f.folder === p.id) || null;
    return null;
  }, []);
  const qlLoadMore = useCallback(() => (cursorRef.current ? fetchPageRef.current(cursorRef.current) : null), []);
  const qlStep = useCallback((key, { follow }) => {
    if (follow) selRef.current.setKeys([key], { anchor: key, focus: key });
    selRef.current.reveal(key);
  }, []);
  const qlClose = useCallback((key) => { if (key) selRef.current.focusItem(key); }, []);
  const openFromQuickLook = (key) => {
    const p = parseKey(key);
    const item = findItem(key);
    if (!item) return;
    if (p.type === 'file') openFile(item);
    else openFolderItem(p.id);
  };
  const infoFromQuickLook = (key) => {
    const p = parseKey(key);
    if (p?.type === 'file') infoForFiles([p.id]);
    else if (p?.type === 'folder') infoForFolder(p.id);
  };

  // Back from a file: once the rows are laid out, the scroll goes back to
  // where it was and the file just viewed is selected and focused. Retried
  // over a few layouts, since the grid measures itself first; the grid's
  // window is brought to the new scroll position before the frame is
  // painted, so no blank rows show.
  const restoring = useRef(returned ? { y: returned.scrollY || 0, focusId: returned.focusId, select: returned.select !== false, tries: 0 } : null);
  // The pictures held for this return have done their job once it has painted.
  useEffect(() => {
    const t = setTimeout(releasePictures, 5000);
    return () => clearTimeout(t);
  }, []);
  useIsoLayoutEffect(() => {
    const r = restoring.current;
    if (!r) return;
    const max = document.documentElement.scrollHeight - window.innerHeight;
    if (max + 1 < r.y && r.tries++ < 6) return;
    restoring.current = null;
    window.scrollTo(0, Math.min(r.y, Math.max(0, max)));
    sel.navRef.current.files?.update?.();
    const k = r.focusId != null && r.select ? fileKey(r.focusId) : null;
    if (k && sel.order.includes(k)) {
      sel.setKeys([k], { anchor: k, focus: k });
      requestAnimationFrame(() => selRef.current?.focusItem(k));
    }
  });

  // ── Editing from the list ─────────────────────────────────────────────────
  // An edit shows at once and is put back if the server refuses it. PATCH
  // merges metadata (updateFile in lib/db.js), so only the edited field is
  // sent, and null clears it; tags go as the whole list, which is what the
  // column edits.
  const editCell = useCallback(async (f, col, value) => {
    const isTags = col.key === 'tags';
    const key = col.field?.key;
    const apply = (x, v) => (isTags ? { ...x, tags: v || [] } : { ...x, metadata: { ...(x.metadata || {}), [key]: v } });
    const previous = isTags ? f.tags : f.metadata?.[key];
    setFiles((prev) => prev.map((x) => (x.id === f.id ? apply(x, value) : x)));
    try {
      const r = await fetch(`/api/files/${f.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(isTags ? { tags: value || [] } : { metadata: { [key]: value } }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(body.error === 'No access' ? 'You can view this file but not edit it.' : body.error || `HTTP ${r.status}.`);
      }
      // The row as stored — tags lowercased, a cleared field as null — but
      // keeping the signed URLs the list holds; the PATCH row is unsigned.
      const saved = body.file || {};
      setFiles((prev) => prev.map((x) => (x.id === f.id
        ? { ...x, tags: saved.tags ?? x.tags, metadata: saved.metadata ?? x.metadata, version: saved.version ?? x.version, updatedAt: saved.updatedAt ?? x.updatedAt }
        : x)));
    } catch (e) {
      setFiles((prev) => prev.map((x) => (x.id === f.id ? apply(x, previous) : x)));
      toast.error(`${col.label} was not saved. ${e.message}`);
    }
  }, [toast]);

  // What an editor offers: the values already in use across the loaded files.
  // Built on demand, once per set of rows, when an editor first asks.
  const suggestionCache = useRef({ files: null, schema: null, defs: null });
  const suggestionsFor = useCallback((col) => {
    const key = col.key === 'tags' ? 'tags' : col.field?.key;
    const c = suggestionCache.current;
    if (c.files !== filesRef.current || c.schema !== schema) {
      suggestionCache.current = { files: filesRef.current, schema, defs: buildFacets(filesRef.current, schema) };
    }
    const def = suggestionCache.current.defs.find((d) => d.key === key);
    return def ? def.values.map((v) => v.value) : [];
  }, [schema]);

  // Admins only; the route checks again. The field arrives as a column that
  // is already shown, so filling it in is the next thing on screen.
  const createField = useCallback(async (spec) => {
    const r = await fetch('/api/admin/metadata', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(spec),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) return body.error || `Could not add the field (HTTP ${r.status}).`;
    const key = `${METADATA_PREFIX}${body.field.key}`;
    changeDisplayRef.current({ fields: [...display.fields.filter((k) => k !== key), key] });
    setSchema(body.schema);
    setAddingField(false);
    toast.success(`Added “${body.field.label}”. ${layout === 'list' ? 'Click a cell in its column to fill it in.' : 'It shows under each name; fill it in from List.'}`);
    return null;
  }, [display.fields, layout, toast]);

  // ── Drag to select ────────────────────────────────────────────────────────
  // A press on empty space in the listing — the gaps between cards, the room
  // around and below them — and a drag draws a selection rectangle
  // (useMarquee). Cards, rows, folders and controls keep their own presses:
  // dragging a card still moves it. The grid or list says which of its items
  // the rectangle touches (marqueeTarget), from its layout.
  const paneRef = useRef(null);
  const marqueeTarget = useRef(null);
  const marquee = useMarquee({
    canStart: (e) => {
      const t = e.target;
      if (!(t instanceof Element) || t.closest(MARQUEE_SKIP)) return false;
      const pane = paneRef.current;
      if (!pane) return false;
      if (pane.contains(t)) return true;
      // The page itself below or beside the listing counts too — the gutter
      // between the sidebar and the first card included — as long as it is
      // level with the pane and clear of the sidebar.
      if (t === e.currentTarget || t.classList.contains('files-layout') || t.classList.contains('files-content')) {
        const b = pane.getBoundingClientRect();
        const side = e.currentTarget.querySelector('.files-layout > aside')?.getBoundingClientRect();
        return e.clientY >= b.top && e.clientX > (side && side.width ? side.right : b.left - 1);
      }
      return false;
    },
    // Keys: the folder items it touches, then the files.
    hitsIn: (rect) => [
      ...(sel.navRef.current.folders?.hits(rect) || []),
      ...(marqueeTarget.current?.hitsIn(rect) || []).map((i) => visible[i] && fileKey(visible[i].id)).filter(Boolean),
    ],
    getSelection: () => sel.keys,
    onSelect: (keys, { base, additive }) => {
      const next = new Set(additive ? base : []);
      for (const k of keys) next.add(k);
      sel.setKeys(next, { focus: keys[keys.length - 1] });
    },
    onClear: () => { if (selected.size || sel.selectedFolders.size || selectingAll) sel.clear(); },
    // The keyboard carries on from the last item the rectangle took.
    onEnd: (keys) => { if (keys.length) sel.focusItem(keys[keys.length - 1], { scroll: false }); },
  });

  // What the grid and the list share: the same files, selection and actions,
  // so switching views never changes what a click or a key does.
  // Everything here is stable across renders unless what it describes
  // changes, so a memoized card or row re-renders only for its own file,
  // selection or tab stop — not for a click on its neighbour.
  const labelFor = kindLabel;
  // Expiry is told by the UTC day, as the dates are read (lib/dam.js): a new
  // one draws every row's badges again.
  const day = Math.floor(Date.now() / 864e5);
  const badgesFor = useCallback((f) => {
    const e = flags.usageRights ? expiryState(f, schema) : null;
    const expiry = e === 'expired' ? <span className="tag tag-danger">Expired</span>
      : e === 'soon' ? <span className="tag tag-warning">Expiring</span>
        : null;
    const review = flags.review ? reviewBadges(f) : null;
    const kept = marks?.file(f) ? <OfflineMark title={fileKeptWords(f) || undefined} /> : null;
    return expiry || review || kept ? <>{expiry}{review}{kept}</> : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flags.usageRights, flags.review, schema, marks, fileKeptWords, day]);
  const itemHandlers = useMemo(
    () => ({ ...sel.handlers, dragStart: canWrite ? onDragFile : undefined, dragFolder: canWrite ? onDragFolder : undefined }),
    [sel.handlers, canWrite, onDragFile, onDragFolder],
  );
  const noFiles = files.length === 0;
  // A folder's file count from the tree: how many placeholder cards to show
  // while its first page loads (one screen's worth at most).
  const expected = folders.find((f) => f.folder === folder)?.count;
  // What there is none of: "No videos in Footage" says more than "Nothing
  // here", and a view that does not flatten says where else to look.
  const emptyWords = useMemo(() => {
    const what = kinds.length === 1 ? KIND_WORDS[kinds[0]] : kinds.length ? 'files of those kinds' : null;
    const where = folder ? `“${baseName(folder)}”` : rootName;
    if (noDrive) return isAdmin
      ? 'Files are kept in drives, and there are none yet. Make one with + beside Drives.'
      : 'Files are kept in drives, and you are not in one yet. Ask an admin to add you to a drive.';
    if (query) return `Nothing in ${where} matches “${query}”.`;
    if (what) return `No ${what} in ${where}${!flat ? ' itself. Turn on Flatten directories in Display to look in its folders too.' : '.'}`;
    return null;
  }, [kinds, folder, rootName, query, flat, noDrive, isAdmin]);
  const emptyState = useMemo(() => {
    if (loading && noFiles) return <SkeletonItems layout={layout} count={expected} />;
    if (showTiles && subfolders.length > 0 && noFiles) return null;
    // Composed, not a sentence alone: a glyph for what is missing, a short
    // title, the sentence, and — where there is one — the thing to do about
    // it (globals.css .empty-state, whose parts arrive a beat apart). The
    // Upload here is a plain button: the header's is the page's one primary.
    const filtered = !noFiles;
    const narrowed = filtered || !!query || kinds.length > 0;
    const glyph = narrowed ? 'list-filter' : noDrive ? 'hard-drive' : 'folder-open';
    const title = filtered ? 'No files match'
      : query ? 'No matches'
        : kinds.length ? `No ${kinds.length === 1 ? KIND_WORDS[kinds[0]] : 'files of those kinds'} here`
          : noDrive ? 'No drive yet' : 'Nothing here yet';
    const body = filtered ? 'No files match those filters.'
      : emptyWords || (canWrite ? 'Drop files anywhere on this page to upload them, or choose them.' : 'Files added here will show up as they arrive.');
    const action = !narrowed && !noDrive && canWrite ? (
      <button type="button" className="btn empty-action" onClick={() => inputRef.current?.click()}>
        <Icon name="upload" size={16} />Upload files
      </button>
    ) : null;
    return (
      <div className="empty empty-state">
        <Icon name={glyph} size={28} className="empty-glyph" /* icons: list-filter hard-drive folder-open upload */ />
        <p className="empty-title">{title}</p>
        <p className="empty-body small">{body}</p>
        {action}
      </div>
    );
  }, [loading, noFiles, layout, expected, showTiles, subfolders.length, canWrite, emptyWords, query, kinds, noDrive]);
  // The view's fields as column definitions: the list's columns, and the
  // line under each name on a card or a tile.
  const gridProps = useMemo(() => ({
    marqueeRef: marqueeTarget,
    navRef: sel.navRef,
    files: visible,
    selected,
    handlers: itemHandlers,
    onMissingThumb: requestThumb,
    labelFor,
    badgesFor,
    emptyState,
    fields: columns,
    rootName,
  }), [sel.navRef, visible, selected, itemHandlers, requestThumb, labelFor, badgesFor, emptyState, columns, rootName]);
  // A stable drop handler for the folder items, which are memoized.
  const treeDrop = useRef(null);
  treeDrop.current = (target, e) => onTreeDrop(target, e);
  const onItemDrop = useCallback((target, e) => treeDrop.current(target, e), []);
  // A move held over a folder opens it (DragPreview): the first folder it
  // opens is a step in history and the next replace it, and a move let go of
  // nowhere steps back to the folder it began in.
  const springOpen = useCallback((path, { replace = false } = {}) => navigate(path, { replace }), [navigate]);
  const springBack = useCallback(() => window.history.back(), []);
  // Once a move has sprung a folder open, anywhere on the page that is not a
  // folder of its own takes it into that folder, as a Finder window does —
  // not in the Column layout, whose columns are other folders.
  const paneDropTarget = canWrite && layout !== 'column';

  // The phone bar's More: the selection's own menu, as a right-click on it
  // would open — for more than one thing with a folder in it, itemsMenu.
  const openSelectionMenu = (anchor) => {
    const paths = [...sel.selectedFolders];
    const firstFile = visible.find((f) => selected.has(f.id));
    const items = paths.length && paths.length + selected.size > 1 ? itemsMenu(paths, [...selected])
      : firstFile ? fileMenu(firstFile) : paths.length ? folderMenu(paths[0]) : null;
    if (items) openMenu({ anchor, returnFocus: anchor }, items);
  };

  // ── Downloading the selection ─────────────────────────────────────────────
  // Each selected file, one after another: the bytes come from the bucket,
  // never through here, so there is no archive to make. Past a few, it asks
  // first — the browser may want leave to save several files at once.
  const downloadSelection = async () => {
    const ids = [...selected];
    if (!ids.length) return;
    if (ids.length > DOWNLOAD_ASK) {
      const ok = await confirm({
        title: `Download ${ids.length} files?`,
        body: 'Each is saved as a file of its own, and your browser may ask whether this page may download several files.',
        confirmLabel: 'Download',
      });
      if (!ok) return;
    }
    // Started a few hundred milliseconds apart, which for a long selection is
    // a while: the activity panel counts them off.
    const task = ids.length > 1
      ? startActivity({ title: `Starting ${ids.length.toLocaleString()} downloads`, done: 0, total: ids.length, detail: countOf(0, ids.length) })
      : null;
    let started = 0;
    ids.forEach((id, i) => setTimeout(() => {
      downloadFile({ id });
      started++;
      task?.update({ done: started, detail: countOf(started, ids.length) });
      if (started === ids.length) task?.end();
    }, i * DOWNLOAD_GAP_MS));
    if (sel.selectedFolders.size) toast.success(`Downloading ${ids.length} file${ids.length === 1 ? '' : 's'}. Folders are not downloaded: open one and select its files.`);
  };

  // The search chip's "change it": the top bar's palette, with the search in it.
  const editQuery = () => window.dispatchEvent(new CustomEvent('onyx:open-palette', { detail: { query } }));
  const loadMoreColumn = useCallback(() => {
    if (cursorRef.current && !loading && !loadingMore && !selectingAll) fetchPageRef.current(cursorRef.current);
  }, [loading, loadingMore, selectingAll]);

  const canMoveSel = selected.size > 0 && canForSome(selected, files, 'edit', { canWrite });
  const canDeleteSel = selected.size > 0 && canForSome(selected, files, 'delete', { canWrite });
  // With folders in it, the selection is moved and deleted as one, as its
  // menu does (moveItemsUI, deleteItemsUI): a folder's changes are `canWrite`'s.
  const selPaths = [...sel.selectedFolders];
  const selWhat = describeItems({ folders: selPaths.length, files: selected.size });
  const canReset = view.builtin && (!!local[view.id] || (view.id === DEFAULT_VIEW_ID && !!legacy));
  const cards = layout === 'grid' || layout === 'tile';
  const fileCount = `${visible.length.toLocaleString()}${visible.length !== files.length ? ` of ${files.length.toLocaleString()}` : ''}${cursor ? '+' : ''}`;
  // Everything the old header and toolbar did that has no button of its own
  // now: selecting, acting on the selection, this folder, refreshing.
  /* icons: check-check square folder-open trash info folder-plus upload pencil refresh-cw */
  const moreItems = (
    <>
      <MenuItem icon="check-check" hint={`${modKey()}A`} disabled={!visible.length && !itemFolders.length} onClick={selectAll}>
        {selectingAll ? 'Selecting…' : 'Select all'}
      </MenuItem>
      <MenuItem icon="square" disabled={!anySelected} onClick={() => sel.clear()}>Deselect all</MenuItem>
      {selPaths.length > 0 ? canWrite && (
        <>
          <MenuItem icon="folder-open" onClick={() => moveItemsUI(selPaths, [...selected])}>Move {selWhat}…</MenuItem>
          <MenuItem icon="trash" danger onClick={() => deleteItemsUI(selPaths, [...selected])}>Delete {selWhat}…</MenuItem>
        </>
      ) : (
        <>
          {canMoveSel && <MenuItem icon="folder-open" onClick={moveSelectedUI}>Move {selected.size} file{selected.size === 1 ? '' : 's'}…</MenuItem>}
          {canDeleteSel && <MenuItem icon="trash" danger onClick={trashSelected}>Delete {selected.size} file{selected.size === 1 ? '' : 's'}…</MenuItem>}
        </>
      )}
      <MenuItem icon="info" hint={`${modKey()}I`} onClick={() => infoForSelection()}>Get info</MenuItem>
      {canWrite && (
        <>
          <MenuSeparator />
          <MenuItem icon="folder-plus" onClick={() => newFolder()}>New folder…</MenuItem>
          <MenuItem icon="upload" onClick={() => folderInputRef.current?.click()}>Upload folder…</MenuItem>
        </>
      )}
      {folder && canWrite && (
        <>
          <MenuSeparator />
          <MenuLabel>This folder</MenuLabel>
          <MenuItem icon="pencil" onClick={() => renameFolderUI(folder)}>Rename…</MenuItem>
          <MenuItem icon="folder-open" onClick={() => moveFolderUI(folder)}>Move…</MenuItem>
          <MenuItem icon="trash" danger onClick={() => deleteFolderUI(folder)}>Delete folder…</MenuItem>
        </>
      )}
      <MenuSeparator />
      <MenuItem icon="refresh-cw" onClick={() => { load(); loadFolders(); }}>Refresh</MenuItem>
    </>
  );

  // The bottom padding travels as a custom property because the inline
  // shorthand below outranks any stylesheet rule: the phone selection bar is
  // fixed, so the page has to reserve room for it, and only the stylesheet
  // knows whether the bar is on screen.
  return (
    <main
      ref={mainRef}
      className={`shell files-main${anySelected ? ' is-selecting' : ''}${sel.selectionMode ? ' is-selection-mode' : ''}${opening && viewersReady && viewers.FileOpening ? ' is-opening' : ''}`}
      style={{ paddingBottom: 'var(--files-pad-b, 64px)' }}
      data-drop-target={paneDropTarget ? folder : undefined}
      data-drop-pane={paneDropTarget ? '' : undefined}
      onDragOver={(e) => e.preventDefault()}
      onDragEnter={onDragEnter}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onContextMenu={onContextMenu}
      onKeyDown={onMenuKey}
      onPointerOver={onFolderHover}
      onFocus={onFolderHover}
      onPointerDown={marquee.onPointerDown}
    >
      {canWrite && (
        <>
          <input
            ref={inputRef}
            type="file"
            multiple
            hidden
            onChange={(e) => { enqueue(filesFromInput(e.target.files)); e.target.value = ''; }}
          />
          <input
            ref={folderInputRef}
            type="file"
            webkitdirectory=""
            hidden
            onChange={(e) => { enqueue(filesFromInput(e.target.files)); e.target.value = ''; }}
          />
        </>
      )}

      <div className={`files-layout${sidebarOpen ? '' : ' is-collapsed'}`}>
        {/* data-drop-lane: a dragged picture hangs beside the tree, not over its folders (DragPreview). */}
        <aside id="files-sidebar" className="files-sidebar" aria-label="Drives and folders" data-drop-lane="">
          <DriveList
            drives={drives}
            usage={driveUsage}
            library={usage.library}
            showLibrary={library}
            activeId={filespaceId}
            pendingId={drivePending ? pendingDrive : null}
            canCreate={isAdmin}
            onOpen={openDrive}
            onNew={() => setNewDrive(true)}
            keptDrive={marks ? keptDrive : undefined}
          />
          <StarredFolders
            stars={stars}
            drives={drives}
            driveId={filespaceId || ''}
            folder={folder}
            canWrite={canWrite}
            onOpen={openStar}
            onUnstar={unstar}
            onDrop={onItemDrop}
          />
          <CollectionsList
            groups={collectionGroups}
            activeId={collectionId}
            schema={schema}
            canCreate={canMakeCollections}
            onOpen={openCollection}
            onStranded={setStrandedOf}
            onNew={() => setEditingCollection({ driveId: filespaceId || '' })}
          />
          <div className="side-folders">
            <Section title={activeDrive ? `Folders in ${activeDrive.name}` : 'Folders'}>
              <div className="folder-list edge-scroll">
                {/* The root is the drive: on a phone the strip's first chip
                    wears its dot, and with the root open the chip is not
                    shown — the drive chip and the title already say it
                    (globals.css, .folder-root). */}
                <FolderDrop target="" enabled={canWrite} onDrop={onTreeDrop} className={`folder-root${folder ? '' : ' is-here'}`} style={{ '--dot': driveColor(filespaceId) }}>
                  <FolderLink active={!folder} onClick={() => navigate('')} path=""><span className="folder-name">{rootName}</span>{keptFolder('') && <OfflineMark size={12} />}</FolderLink>
                </FolderDrop>
                <FolderTree
                  folders={folders}
                  summaries={summaries}
                  selected={folder}
                  onSelect={navigate}
                  canWrite={canWrite}
                  onDrop={onItemDrop}
                  storageKey={`onyx.tree.open:${filespaceId || 'all'}`}
                  keptFolder={marks ? keptFolder : undefined}
                />
              </div>
            </Section>
          </div>
          {canTrash && (
            <a className="folder-link side-trash" href="/trash">
              <Icon name="trash" size={14} />
              <span className="folder-name">Trash</span>
            </a>
          )}
        </aside>

        <div className="files-content">
          <FilesHeader
            folder={activeCollection ? '' : folder}
            rootName={activeCollection ? activeCollection.name : rootName}
            color={driveColor(filespaceId)}
            canWrite={canWrite && !collectionId}
            onOpen={navigate}
            onUp={goUp}
            onDrop={onTreeDrop}
            onUploadFiles={() => inputRef.current?.click()}
            onUploadFolder={() => folderInputRef.current?.click()}
            onNewFolder={() => newFolder()}
            filespaceId={filespaceId}
            onOpenFile={openFile}
            onShowRecent={viewId === 'recent' ? undefined : () => applyView('recent')}
            onShare={folderShareItem(folder) ? () => setSharingFolder(folder) : null}
            sidebarOpen={sidebarOpen}
            onToggleSidebar={toggleSidebar}
          />

          {collectionId && (
            <CollectionBar
              collection={activeCollection}
              schema={schema}
              onEdit={activeCollection?.canEdit ? () => setEditingCollection({ collection: activeCollection }) : null}
              onClose={() => navigate('')}
            />
          )}

          <FilesToolbar
            sort={sort}
            onSort={changeSort}
            filters={flags.metadata ? { open: filtersOpen, onToggle: () => toggleFilters(), count: countActive(facets) } : null}
            query={query}
            onClearQuery={() => applyQuery('')}
            onEditQuery={editQuery}
            chips={flags.metadata && hasAnyFacet(facets) ? (
              <ActiveFilters inline defs={facetDefs} selected={facets} onToggle={toggleFacet} onClear={() => setFacets({})} />
            ) : null}
            viewMenu={(
              <ViewMenu
                view={view}
                builtins={BUILTIN_VIEWS}
                mine={offeredViews}
                dirty={dirty}
                driveNames={driveNames}
                onView={applyView}
                onSaveChanges={saveViewChanges}
                onRevert={revertView}
                onSaveAs={() => setSavingView(true)}
                onManage={() => setManagingViews(true)}
                canManage={customViews.length > 0}
              />
            )}
            selectedCount={anySelected}
            onDownload={downloadSelection}
            downloadCount={selected.size}
            moreMenu={<MoreMenu>{moreItems}</MoreMenu>}
            display={(
              <DisplayPopover
                display={display}
                available={available}
                defaults={view.defaults?.display || normalizeDisplay(view.display)}
                onChange={changeDisplay}
                builtin={view.builtin}
                viewName={view.name}
                dirty={dirty}
                onSave={saveViewChanges}
                onRevert={revertView}
                canReset={canReset}
                onReset={resetView}
                onAddField={isAdmin && flags.metadata ? () => setAddingField(true) : undefined}
                searching={!!query}
              />
            )}
          />

          {flags.metadata && filtersOpen && (
            <FilterPanel
              id="files-filters"
              defs={facetDefs}
              selected={facets}
              onToggle={toggleFacet}
              onClear={() => setFacets({})}
              onClose={() => toggleFilters(false)}
            />
          )}

          {error && (
            <div className="card files-error">
              <p className="small" style={{ margin: 0, color: 'var(--danger)' }}>{error}</p>
            </div>
          )}

          <section
            className="files-pane"
            ref={paneRef}
            data-layout={layout}
            data-card-size={display.size}
            data-thumb={display.thumb}
          >
            {layout === 'column' && !collectionId ? (
              <ColumnView
                folder={folder}
                rootName={rootName}
                tree={folders}
                itemFolders={itemFolders}
                files={visible}
                more={!!cursor}
                onLoadMore={loadMoreColumn}
                pending={loading}
                selected={selected}
                selectedFolders={sel.selectedFolders}
                handlers={itemHandlers}
                navRef={sel.navRef}
                marqueeRef={marqueeTarget}
                loadColumn={loadColumn}
                columnKey={columnKey}
                matches={matchesFacets}
                onNavigate={openColumnAt}
                onOpenFolder={openFolderItem}
                onGoUp={goUp}
                onOpenFile={openFile}
                canWrite={canWrite}
                onDrop={onItemDrop}
                labelFor={labelFor}
                badgesFor={badgesFor}
                onMissingThumb={requestThumb}
                fields={columns}
                cardSize={display.size}
                keptFolder={marks ? keptFolder : undefined}
                keptFile={marks ? keptFile : undefined}
                emptyText={emptyWords || (noFiles ? 'Nothing here' : 'No files match those filters.')}
              />
            ) : layout === 'list' ? (
              <FileList
                {...gridProps}
                pending={loading}
                sort={sort}
                onSort={changeSort}
                columns={columns}
                canEdit={canWrite}
                onEdit={editCell}
                suggestionsFor={suggestionsFor}
                onOpenFolder={navigate}
                usageRights={!!flags.usageRights}
                before={itemFolders.length > 0 ? (cols) => (
                  <FolderRows
                    folders={itemFolders}
                    summaries={summaries}
                    columns={cols}
                    selected={sel.selectedFolders}
                    handlers={itemHandlers}
                    canWrite={canWrite}
                    onDrop={onItemDrop}
                    navRef={sel.navRef}
                    keptFolder={marks ? keptFolder : undefined}
                  />
                ) : null}
              />
            ) : (
              <>
                {itemFolders.length > 0 && (
                  <div className="files-section">
                    <h2 className="files-section-label">
                      Folders<span className="files-section-count"> · {Math.min(itemFolders.length, MAX_TILES).toLocaleString()}</span>
                    </h2>
                    <FolderTiles
                      folders={itemFolders}
                      summaries={summaries}
                      filespace={filespaceId || ''}
                      cardSize={display.size}
                      selected={sel.selectedFolders}
                      handlers={itemHandlers}
                      canWrite={canWrite}
                      onDrop={onItemDrop}
                      navRef={sel.navRef}
                      keptFolder={marks ? keptFolder : undefined}
                    />
                  </div>
                )}
                {!noFiles && cards && (
                  <h2 className="files-section-label">
                    Files<span className="files-section-count"> · {fileCount}</span>
                  </h2>
                )}
                {layout === 'tile' ? (
                  <TileGrid {...gridProps} pending={loading} cardSize={display.size} />
                ) : (
                  // While a folder loads, the listing that was on screen stays,
                  // dimmed (`pending`) — or, with nothing before it, cards of the
                  // same shape: never an empty pane.
                  <FileGrid {...gridProps} pending={loading} thumbFit={display.thumb} cardSize={display.size} />
                )}
              </>
            )}
            {/* Sentinel for infinite scroll. Rendered only while a next page
                exists, so reaching the end is what stops the observer. The
                Column layout pages its own column instead. */}
            {cursor && layout !== 'column' && <div ref={sentinelRef} style={{ height: 1 }} />}
            {loadingMore && layout !== 'column' && <div className="empty" style={{ padding: 24 }}>Loading more…</div>}
          </section>
        </div>
      </div>
      {/* Phone only, and shown by the stylesheet rather than a viewport check
          in JS: the toolbar scrolls away, leaving a selection with nothing to
          act on. Rendered whenever something is selected — .files-selbar is
          display:none above the phone breakpoint, so a JS check here could
          only disagree with the CSS during hydration. */}
      {anySelected > 0 && (
        <div className="files-selbar" role="toolbar" aria-label="Selection">
          <span className="small">{anySelected} selected</span>
          <div className="spacer" />
          {/* Download is here rather than in the toolbar on a phone (the
              toolbar has scrolled away, and it needs a selection anyway);
              More is the menu a long-press would have opened: the one a
              right-click on the selection opens. Done clears, it commits
              nothing, so it is not the page's lit button. */}
          {selected.size > 0 && <button type="button" className="btn" onClick={downloadSelection}>Download</button>}
          <button type="button" className="btn" aria-haspopup="menu" onClick={(e) => openSelectionMenu(e.currentTarget)}>More</button>
          {selPaths.length > 0 && canWrite ? (
            // With folders in it, all of it, as the menus' Delete is.
            <button type="button" className="btn btn-danger" onClick={() => deleteItemsUI(selPaths, [...selected])}>Remove</button>
          ) : selected.size > 0 && canForSome(selected, files, 'delete', { canWrite }) && (
            // Folders this role may not remove stay: with some selected, the
            // count says how many files this removes.
            <button type="button" className="btn btn-danger" onClick={trashSelected}>
              {selPaths.length ? `Remove ${selected.size}` : 'Remove'}
            </button>
          )}
          <button type="button" className="btn" onClick={() => sel.clear()}>Done</button>
        </div>
      )}
      <UploadPanel
        snapshot={uploadSnap}
        onCancel={queue.cancel}
        onRetry={queue.retry}
        onRetryFailed={() => uploadSnap?.items.filter((i) => i.status === 'error').forEach((i) => queue.retry(i.id))}
        onClear={() => { queue.clear(); settled.current = { done: 0, error: 0 }; }}
      />
      {dragging && canWrite && (
        <div className="drop-overlay" aria-hidden>
          <div className="stack" style={{ textAlign: 'center', gap: 'var(--s1)' }}>
            <strong>Drop to upload</strong>
            <span className="small muted">Files and folders go into {folder || rootName}</span>
          </div>
        </div>
      )}
      <MarqueeRect store={marquee.store} />
      <DragLayer folder={folder} onSpring={springOpen} onBack={springBack} onPrefetch={prefetch} />
      {viewersReady && viewers.QuickLook && (
        <viewers.QuickLook
          apiRef={quickLookApi}
          pending={quickLookPending}
          order={sel.order}
          selectedKeys={sel.keys}
          find={findItem}
          more={!!cursor}
          loadMore={qlLoadMore}
          onStep={qlStep}
          onClose={qlClose}
          onOpen={openFromQuickLook}
          onInfo={infoFromQuickLook}
          onOriginalBlob={requestThumb ? (f, blob) => requestThumb(f, { blob }) : undefined}
          prefetch={{
            rootRef: mainRef,
            router,
            // Not one being opened: its page is already on the way.
            selectedId: !opening && selected.size === 1 && !sel.selectedFolders.size ? [...selected][0] : null,
            find: prefetchFind,
          }}
        />
      )}
      {opening && viewersReady && viewers.FileOpening && (
        <div className="file-opening-overlay" style={{ top: opening.top }}>
          <viewers.FileOpening
            file={opening.file}
            handoff={opening.handoff}
            backHref={`${typeof window !== 'undefined' ? window.location.pathname + window.location.search : '/files'}`}
          />
        </div>
      )}
      {confirmElement}
      {deleteElement}
      {promptElement}
      {pickerElement}
      {contextMenuElement}
      {downloadAs.element}
      <StrandedCollection
        collection={strandedOf}
        driveName={activeDrive?.name || ''}
        canMove={canMakeCollections}
        onClose={() => setStrandedOf(null)}
        onMove={moveStranded}
        onDelete={deleteStranded}
      />
      <CollectionEditor
        open={!!editingCollection}
        collection={editingCollection?.collection || null}
        driveName={drives.find((d) => d.id === (editingCollection?.collection?.driveId ?? editingCollection?.driveId))?.name || ''}
        schema={schema}
        onClose={() => setEditingCollection(null)}
        onSave={saveCollection}
        onDelete={deleteCollectionUI}
      />
      <FolderMetaDialog
        open={taggingFolder != null}
        folder={taggingFolder}
        meta={folders.find((f) => f.folder === taggingFolder) || null}
        schema={schema}
        onClose={() => setTaggingFolder(null)}
        onSave={saveFolderMeta}
      />
      {isAdmin && flags.metadata && addingField && (
        <NewFieldDialog open onClose={() => setAddingField(false)} onCreate={createField} />
      )}
      <ShareDialog
        file={sharing}
        open={!!sharing}
        onClose={() => setSharing(null)}
        canReview={reviewLinks && !!sharing && isReviewableKind(effectiveKind(sharing))}
      />
      <ShareDialog
        folder={sharingFolder ? { path: sharingFolder, filespaceId } : null}
        open={!!sharingFolder}
        onClose={() => setSharingFolder(null)}
        canCreate={folderLinks}
      />
      {covering && (
        <CoverDialog
          file={covering}
          onClose={() => setCovering(null)}
          onChanged={(row) => {
            setFiles((prev) => prev.map((x) => (x.id === row.id ? mergeBackfilled(x, row) : x)));
            listingCache.clear();
            setCovering(null);
            toast.success(`Changed the cover of “${covering.name}”.`);
          }}
        />
      )}
      {savingView && (
        <SaveViewDialog
          open
          onClose={() => setSavingView(false)}
          onSave={saveViewAs}
          drive={activeDrive}
          suggestion={view.builtin && view.id !== DEFAULT_VIEW_ID ? `${view.name} — ${rootName}` : ''}
        />
      )}
      {managingViews && (
        <ManageViewsDialog
          open
          onClose={() => setManagingViews(false)}
          views={customViews}
          drives={drives}
          onRename={renameView}
          onRescope={rescopeView}
          onDelete={deleteView}
        />
      )}
      {isAdmin && (
        <NewDriveDialog
          open={newDrive}
          onClose={() => setNewDrive(false)}
          onCreated={(d) => {
            setNewDrive(false);
            toast.success(`Made the drive “${d.name}”, with you as its owner. Add its members from its menu.`);
            openDrive(d.id);
            router.refresh();
          }}
        />
      )}
      <DriveMembersDialog drive={membersOf} open={!!membersOf} onClose={() => setMembersOf(null)} />
      <InfoDialog
        info={info}
        schema={schema}
        onClose={() => setInfo(null)}
        onOpenFile={openFile}
        onDownload={downloadFile}
        onOpenFolder={navigate}
        onOpenDrive={openDrive}
        onDriveMembers={(d) => setMembersOf(d)}
      />
    </main>
  );
}

/**
 * Placeholders with exactly the geometry of the cards (or rows) they stand
 * in for, while a folder's first page is on its way and there is nothing
 * from before to keep on screen. `count` is the folder's file count from the
 * tree, when it is known; never more than a screen's worth.
 */
function SkeletonItems({ layout, count }) {
  const rows = layout === 'list' || layout === 'column';
  const n = Math.max(1, Math.min(Number.isFinite(count) && count > 0 ? count : 12, rows ? 16 : 18));
  const items = Array.from({ length: n }, (_, i) => i);
  if (rows) {
    return (
      <div className="filelist-skeleton" aria-busy="true" aria-label="Loading">
        {items.map((i) => (
          <div key={i} className="filelist-row filelist-cols is-skeleton" aria-hidden>
            <span className="filelist-thumb"><span className="filecard-thumb" /></span>
            <span className="skeleton-line" />
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="files-grid is-skeleton" aria-busy="true" aria-label="Loading">
      {items.map((i) => (
        <div key={i} className="card filecard is-skeleton" aria-hidden>
          <div className="filecard-thumb" />
          <div className="filecard-text">
            <div className="skeleton-line" />
            <div className="skeleton-line is-short" />
          </div>
        </div>
      ))}
    </div>
  );
}

function Section({ title, children }) {
  return (
    <div className="side-section">
      <h3 className="side-title">{title}</h3>
      {children}
    </div>
  );
}

function FolderLink({ active, onClick, children, draggable = false, onDragStart, path }) {
  return (
    <button
      onClick={onClick}
      data-folder={path}
      className={`small folder-link${active ? ' active' : ''}`}
      aria-current={active ? 'true' : undefined}
      draggable={draggable}
      onDragStart={onDragStart}
    >
      {children}
    </button>
  );
}

// The folders someone has opened, per filespace, kept across visits.
function readOpen(key) {
  try { return new Set(JSON.parse(localStorage.getItem(key) || '[]')); } catch { return new Set(); }
}

/**
 * The sidebar's folders as a tree. The API sends every folder path, ancestors
 * included, with its parent. Top-level folders show; a folder's children show
 * once it is opened, and which are open is remembered per filespace. Selecting
 * a folder opens it and everything above it, so the row just chosen is on
 * screen rather than inside a collapsed branch.
 *
 * Beside each name, the files in it and everything beneath it — the number
 * its card on the page leads with (`summaries`, lib/folder-ops.js). Its own
 * files alone would put a 0 beside a folder that holds only subfolders.
 *
 * With write access, a folder can be dragged onto another to move it, and
 * files dragged from the grid (or the desktop) can be dropped on one.
 */
// Memoized: a click or an arrow in the pane re-renders the page, and the tree
// of a big library is hundreds of rows that have not changed.
const FolderTree = memo(function FolderTree({ folders, summaries, selected, onSelect, canWrite, onDrop, storageKey, keptFolder }) {
  const [open, setOpen] = useState(() => new Set());
  const loaded = useRef(null);

  // Read after mount: the server render has no localStorage, and reading it
  // during the first render would mismatch the HTML.
  useEffect(() => {
    const saved = readOpen(storageKey);
    loaded.current = storageKey;
    setOpen((prev) => new Set([...saved, ...prev]));
  }, [storageKey]);

  useEffect(() => {
    if (loaded.current !== storageKey) return;
    try { localStorage.setItem(storageKey, JSON.stringify([...open].slice(0, 2000))); } catch {}
  }, [open, storageKey]);

  const children = useMemo(() => {
    const paths = new Set(folders.map((f) => f.folder));
    const byParent = new Map();
    for (const f of folders) {
      // A folder shared on its own arrives without its parent. Show it at the
      // top level rather than under a branch that never renders.
      const parent = paths.has(f.parent) ? f.parent : '';
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent).push(f);
    }
    return byParent;
  }, [folders]);

  useEffect(() => {
    if (!selected) return;
    setOpen((prev) => {
      const next = new Set(prev);
      for (let p = selected; p; p = p.slice(0, Math.max(p.lastIndexOf('/'), 0))) next.add(p);
      return next;
    });
  }, [selected]);

  const toggle = (path) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    return next;
  });
  const expand = (path) => setOpen((prev) => (prev.has(path) ? prev : new Set(prev).add(path)));

  const rows = [];
  const walk = (parent, depth) => {
    for (const f of children.get(parent) || []) {
      rows.push({ f, depth });
      if (open.has(f.folder)) walk(f.folder, depth + 1);
    }
  };
  walk('', 0);

  return rows.map(({ f, depth }) => {
    const isOpen = open.has(f.folder);
    const hasKids = children.has(f.folder);
    return (
      <FolderDrop
        key={f.folder}
        target={f.folder}
        enabled={canWrite}
        onDrop={onDrop}
        onDragHold={hasKids && !isOpen ? () => expand(f.folder) : undefined}
        className="folder-row"
        style={{ '--depth': depth }}
      >
        {hasKids ? (
          <button
            className="folder-toggle"
            onClick={() => toggle(f.folder)}
            aria-expanded={isOpen}
            aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${f.folder}`}
          >
            <Icon name={isOpen ? 'chevron-down' : 'chevron-right'} size={12} /* icons: chevron-down chevron-right */ />
          </button>
        ) : (
          <span className="folder-toggle" aria-hidden />
        )}
        <FolderLink
          path={f.folder}
          active={selected === f.folder}
          onClick={() => onSelect(f.folder)}
          draggable={canWrite}
          onDragStart={canWrite ? (e) => startFolderDrag(e, f.folder) : undefined}
        >
          <span className="folder-name">{f.name}</span>
          {keptFolder?.(f.folder) && <OfflineMark size={12} />}
          {f.count != null && <span className="muted folder-count">{summaries?.get(f.folder)?.total ?? f.count}</span>}
        </FolderLink>
      </FolderDrop>
    );
  });
});
