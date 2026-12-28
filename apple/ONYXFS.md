# onyxfs — each Onyx drive as its own disk on the Mac

## What the owner asked for

"Mount each drive on Onyx as a hard drive in my Mac, as a way of streaming
data. Currently it's showing inside a localhost; it needs to act like its own
drive with its own folder structure. Our own proprietary file system, called
onyxfs."

Today (0.4.0) a drive is an NFS mount of rclone's loopback server inside
`~/Onyx/<Drive>`: macOS classes it as a *network* volume from "localhost",
not local, not ejectable, reporting the Mac's own disk size. Only a real file
system can be a disk. On macOS that is **FSKit**: a user-space file system as
an app extension, no kernel extension, no macFUSE.

## The shape

```
Finder / Premiere / Resolve
        │  VFS
      kernel (+ macOS 27 kernel data cache for FSKit volumes)
        │
     fskitd ── OnyxFS.appex  (FSKit module "onyxfs", sandboxed, one process per mounted drive)
                   │  onyxfs bridge protocol v1: HTTP/1.1 on 127.0.0.1, per-volume session key
                   ▼
              Onyx.app  (the existing DAVServer listener gains /fs/v1/*)
                   ├─ DriveMirror / MirrorIndex  → the tree: names, sizes, dates, versions
                   ├─ PinStore                   → bytes of files kept offline, served locally
                   └─ presigned GET (OnyxAPI)    → where the bytes live in storage
                                                     (the extension range-reads storage directly)
```

- File system type (`FSShortName`): `onyxfs` (dev builds: `onyxfsdev`).
  Resource URL scheme: `onyxfs-drive` — NOT `onyxfs:`, which is the app's
  registered sign-in hand-off scheme (CLAUDE.md).
- Extension: `OnyxFS.appex` in `Onyx.app/Contents/Extensions/`, bundle id
  `io.onyxfs.app.fs` (dev builds: `io.onyxfs.app.dev.fs`), display name "Onyx".
- Onyx Dev's file system is `onyxfsdev`, personality "Onyx Dev"
  (build-mac.sh sets both). Both called `onyxfs`, each app's sweep for disks
  an earlier run left (`DiskMounter.clearStale`, by type name) ejected the
  other's — and the real Onyx took its drives as ejected by the person, and
  forgot them — and FSKit's lookup by name reached whichever copy it picked.
  The app reads its own name from its extension's Info.plist; the extension
  (`FileSystemKind.shortName`) reports it to statfs and seeds each drive's
  volume UUID with it. FSKit itself lists two modules of one name side by
  side.
- macOS can hold on to an earlier extension. After 0.5.2 replaced a 0.5.1
  whose extension had failed as it started (below), `fskit_agent` went on
  listing no module for `io.onyxfs.app.fs` — switched on, registered,
  signed — until it restarted; every drive went to `~/Onyx`, read-only, with
  nothing said. Now a copy that carries its extension but finds it unlisted
  says so (`DiskMounter.Availability.notLoaded`, Settings › Finder: restart
  the Mac). While developing, `killall -9 fskit_agent` does the same (it
  ignores SIGTERM, and SIP refuses `launchctl kickstart`); it also takes
  down every other FSKit volume, Xcode's DeviceFS included.
- Or it can hold on to an earlier *record* of the app. The updater swaps the
  new bundle in by rename, and LaunchServices went on describing the copy
  it replaced: listed and switched on, the extension still stopped as it
  started — `Fatal error: Invalid bundle record for current process`
  (ExtensionFoundation, after "Finding containing app and retrying load of
  record for appex"), SIGTRAP — which FSKit reports to the app as
  NSCocoaErrorDomain 4099, "Couldn't communicate with a helper
  application". Every drive went to `~/Onyx`, read-only, after the updates
  to 0.5.5 and 0.5.6. Since 0.5.7 the updater registers the new copy and
  unregisters the old one (`lsregister -f -R -trusted`, `-u`) before opening
  it — now in that order, the new one first, or macOS forgets the file
  system was switched on ("Kept on across updates", below); the app
  registers itself (`LSRegisterURL`) before its first disk mounts, for a
  copy an older updater installed; and a mount that fails that way is tried
  once more after registering again, then Settings › Finder says to restart
  the Mac. By hand:
  `lsregister -f -R -trusted /Applications/Onyx.app; killall -9 fskit_agent`
  (lsregister is in LaunchServices.framework/Support).
- Each drive mounts at `/Volumes/<Drive name>` through
  `FSClient.shared.mountSingleVolume(resource:bundleID:options:)` (macOS 27,
  entitlement `com.apple.developer.fskit.mount` on the app). The volume is
  local, ejectable, shows the drive's own size, has the drive's folders at its
  root, appears in Finder's sidebar under Locations and on the Desktop.
- macOS 26 and older, or when the extension is not enabled/entitled (or not
  yet taken in by macOS, above): the existing rclone NFS mount in `~/Onyx`
  stays as the fallback. Nothing is removed. When it is the switch being
  off, the fallback is not silent ("Kept on across updates").

**Read and write, in this build.** The owner: "make sure we have permission
to read and write when copying files in Finder. Both Finder and web should
always be the same." So: reads stream (Phase A below); and copying a file onto
the drive uploads it to Onyx, new folder / rename / move / delete in Finder do
the same on the web (delete = the web's trash), a file saved over is replaced
in place (same file, same comments), and web changes reach Finder within
seconds. A drive the account can only view mounts read-only; the server
re-checks every write anyway. See "Writes" at the end.

## Security

The resource URL is visible to every local account in `mount` output, so it
carries only a **one-time ticket**, never a lasting secret:

`onyxfs-drive://127.0.0.1:<bridgePort>/<scope>?ticket=<ticket>&name=<drive name, percent-encoded>&v=1`

(`name` lets FSKit's probe name the volume without spending the ticket.)

- `<scope>` is `drive.<id>` or `library` (SyncDomain.identifier).
- The app issues a ticket per mount (32 random bytes, base64url), valid for
  120 s and for one exchange. The extension exchanges it for a **session key**
  (32 random bytes) that lives only in the two processes' memory.
- Every other request carries `Authorization: Bearer <session>`. A session is
  bound to its scope. Sessions end when the app quits (in memory only) or the
  drive is unmounted — by Onyx or ejected in Finder alike
  (`DriveService.setUpDisks`).
- This closes the hole the NFS mount had (any local account could mount
  rclone's unauthenticated NFS port).

## Bridge protocol v1 (app side, on the DAVServer listener)

All JSON (UTF-8), `Content-Type: application/json`. Errors:
`{ "error": "<sentence>" }` with 400/401/404/409/500/503 (and 507, below), plus
`"errno": n` when the status cannot say what Finder should report — ENOTEMPTY,
ENOTDIR, EISDIR, ENOSPC, ENAMETOOLONG, and only those; the extension maps any
other refusal by its status. Paths are absolute
within the drive, `/`-separated, NFC-normalized, no trailing slash except the
root `/`, never containing `..` or empty segments. Names are matched
case-insensitively (case-preserving), as the mirror and Finder do: a folder
never holds two names that differ only in case.

**Entry** (a file or folder):
```json
{ "name": "Take 1.mov", "type": "file", "id": "uuid-or-null", "size": 123,
  "mtime": 1790460000.5, "version": "opaque-string", "local": false }
```
- `type`: `"file"` or `"dir"`. Folders have `id: null`, `size: 0`,
  `version` = a stable hash of the folder path, `mtime` = newest child's or 0.
- `version` changes whenever the file's bytes may have changed (use the
  mirror's modified time + size + storage key — whatever MirrorEntry has that
  moves with content). It keys the extension's chunk cache.
- `local`: the bytes are on this Mac (kept offline), so `/data` serves them
  without the network.

Endpoints:

1. `POST /fs/v1/session` — body `{ "ticket": "…" }`, no bearer.
   200:
   ```json
   { "session": "…", "generation": 42,
     "volume": { "scope": "drive.abc", "name": "Client Deliverables",
                 "readOnly": true, "totalBytes": 0, "usedBytes": 123456,
                 "fileCount": 1234 },
     "cacheLimitBytes": 53687091200 }
   ```
   `totalBytes` 0 = unknown (the extension then reports used + a large free
   figure, e.g. used + 8 TiB, so apps never think it's full). 401 for an
   unknown/used/expired ticket.
2. `GET /fs/v1/list?path=/a/b` → `{ "path": "/a/b", "generation": 42, "entries": [Entry…] }`.
   404 when there is no such folder. Order: folders first, then files, by name.
3. `GET /fs/v1/stat?path=/a/b/c.mov` → `{ "generation": 42, "entry": Entry }`, 404 if absent.
   `path=/` returns the root as a dir entry named after the drive.
4. `GET /fs/v1/source?id=<fileId>` →
   `{ "kind": "remote", "url": "https://…presigned…", "expiresAt": 1790460900, "size": 123, "version": "…" }`
   or `{ "kind": "local", "size": 123, "version": "…" }` (then read via `/data`).
   The presigned URL is valid ≥ 15 min; the extension refreshes it before
   `expiresAt - 60` and once on a 403 from storage. Authorize → filter →
   presign: only files in this session's scope (the mirror already holds only
   what the account may see).
5. `GET /fs/v1/data?id=<fileId>` with `Range: bytes=a-b` → 206 bytes from the
   pinned copy on this Mac; if the file is not local, 307 to the presigned URL.
6. `GET /fs/v1/changes?since=<generation>&wait=25` → long-poll, answers as soon
   as the mirror changes (or after `wait` seconds with no change):
   `{ "generation": 43, "all": false, "paths": ["/a/b", "/"] }` — folders whose
   listing changed. `all: true` = drop everything (e.g. the mirror was rebuilt).
7. `GET /fs/v1/volume` → the `volume` object from (1), fresh.

(And 12, `GET /fs/v1/icon`, under "The drive's icon" at the end; 13,
`POST /fs/v1/activity`, under "Activity" after it; and 14, `POST
/fs/v1/unzip`, under "Archive Utility" after that.)

`generation` is a per-scope counter that moves every time that drive's mirror
changes.

## The extension's engine (OnyxFSCore — pure Swift, no FSKit, unit-tested)

A SwiftPM library target `OnyxFSCore` in the OnyxKit package (its own target,
depending on nothing but Foundation), so the extension stays small and the
logic is testable with `swift test`.

- `FSBridgeClient` — the protocol above over URLSession (ephemeral config,
  HTTP/1.1 keep-alive to 127.0.0.1, 30 s timeouts; writes 180 s, on
  connections of their own, "Copying thousands" below; `changes` 40 s). Parses
  the resource URL. Typed errors: `.disconnected` (401 / connection refused /
  dropped — the app is gone or restarted; the change watch stops only once
  `/volume` has also gone unanswered three times a second apart, so a
  long-poll lost to sleep or a busy listener does not end it for the rest of
  the mount), `.notFound`, `.server(String)`.
- `NodeTable` (actor) — stable `UInt64` item ids per path (root = 2, then
  monotonically from 16), the latest Entry per path, directory listings cached
  until `changes` invalidates them (or 30 s TTL as a backstop), a background
  task running the `changes` long-poll.
- `ChunkStore` (actor) — on-disk chunk cache in the extension's own Caches
  folder: one file per chunk, key = `sha256(fileId + version)/<index>`, LRU
  eviction to `cacheLimitBytes` (default 50 GiB), survives restarts, tolerates
  a corrupt/partial chunk (discard).
- `FileReader` (actor, one per open file) — `read(offset:length:) async throws -> Data`:
  8 MiB chunks; sequential detection; read-ahead window that grows 2 → 16
  chunks (≤ 128 MiB) while reads stay sequential and resets on a seek; up to 4
  chunk fetches in flight; in-flight de-duplication; remote chunks by HTTP
  Range GET on the presigned URL (refresh + retry once on 403/400 from
  storage, 3 attempts with backoff on network errors), local files via
  `/fs/v1/data`; short final chunk handled; reads past EOF return what exists.
  A chunk goes to the reads waiting on it as it arrives, and into the cache
  after: they do not wait on its digest and write (a scrub's first read at a
  new place, 5.8 → 3.1 ms on loopback), and a read of it meanwhile is handed
  the same bytes. At most 6 chunks are held in memory, those on their way and
  those not yet written together, so a slow disk holds fetching back.
- All of it under `apple/OnyxKit/Sources/OnyxFSCore/`, tests under
  `apple/OnyxKit/Tests/OnyxFSCoreTests/` with a stub bridge (URLProtocol or a
  tiny local HTTP server).

## The FSKit glue (OnyxFS.appex)

- `@main struct OnyxFSExtension: UnaryFileSystemExtension` →
  `OnyxFileSystem: FSUnaryFileSystem, FSUnaryFileSystemOperations`:
  probe/load an `FSGenericURLResource` with scheme `onyxfs`; load exchanges
  the ticket and builds the volume.
- `OnyxVolume: FSVolume` — read-only: activate (root item), lookup, enumerate
  directory (with attributes), get attributes, read, open/close, statfs
  (`volumeStatistics` from the volume object), path conf, capabilities
  (case-insensitive, case-preserving, 64-bit ids, no hard links or symlinks;
  extended attributes kept on this Mac, under "Writes"), write
  operations → `EROFS`. macOS 27's data cache handler: grant `readCache` for
  files so the kernel caches pages. Items: `OnyxItem: FSItem` carrying the
  NodeTable id. Owner = the mounting user; modes 0555/0444.
- Info.plist (`EXAppExtensionAttributes`): `EXExtensionPointIdentifier`
  `com.apple.fskit.fsmodule`, `FSShortName` `onyxfs` (`onyxfsdev` in a dev
  build, set by build-mac.sh: each app clears the stale disks of its own kind
  at launch; also statfs's type name and the seed of each drive's volume
  UUID, so the two copies' disks never share one), `FSSupportedSchemes`
  `["onyxfs-drive"]`, `FSActivateOptionSyntax` `{ shortOptions: "" }`, plus the
  keys needed for generic URL resources.
- Entitlements: `com.apple.security.app-sandbox`,
  `com.apple.developer.fskit.fsmodule`, `com.apple.security.network.client`.
  Needs a Developer ID provisioning profile for `io.onyxfs.app.fs` with the
  FSKit capability (`apple/.signing/OnyxFS.provisionprofile`).
- Entry point: ExtensionFoundation's `EXExtensionMain` (`-e _EXExtensionMain`
  in Package.swift), as Xcode links an ExtensionKit extension. It reads the
  `-LaunchArguments` ExtensionKit starts the process with, then calls
  main.swift. Linked to start at main.swift instead, the extension traps in
  `_EXRunningExtension` before any Onyx code runs (0.5.0 and 0.5.1), and
  every drive falls back to ~/Onyx. Run by hand, a correctly linked one
  says "An XPC Service cannot be run directly." and exits.

## The app side

- `FSSessions` — tickets and sessions (above).
- `FSResponder` (OnyxKit, like DAVResponder, unit-tested) — answers /fs/v1
  from a DriveMirror index + PinStore + a presign function.
- `DiskMounter` (OnyxMac, macOS 27) — is our module installed and enabled
  (`FSClient.shared.installedExtensions`)? Mount with
  `mountSingleVolume`; unmount through Disk Arbitration
  (`FileManager.unmountVolume(at:)`, or `DADiskUnmount` by force when
  quitting and for disks an earlier run left) — fskitd mounted the volume,
  so unmount(2) is EPERM for the app; remount after the app restarts
  (sessions died with it); report mounting / mounted / failed like
  MountManager. DriveService uses it when available, else MountManager
  (NFS). On macOS 27.0 an eject takes some 10 s: Disk Arbitration waits out
  an unmount approval that no one gives for an FSKit volume (a disk image
  goes in under half a second), then unmounts at once.
- Settings → Finder: which way drives mount; when the module is not enabled,
  a button that opens System Settings' File System Extensions pane
  (`FSClient.shared.openFileSystemExtensionsSettings()`). The menu bar's
  panel says it too, while drives are in `~/Onyx` because of it ("Kept on
  across updates").
- `scripts/build-mac.sh`: builds `OnyxFS`, assembles
  `Contents/Extensions/OnyxFS.appex`, signs it with its entitlements and
  profile; adds `com.apple.developer.fskit.mount` to the app's entitlements
  only when the app's profile grants it (a restricted entitlement a profile
  does not grant stops the app from launching).

## Kept on across updates

The owner, on 0.5.18: "we lost our custom drive icons when mounted. also
localhost network still showing up on sidebar. these drives should be
mounted individually." Every drive was an NFS mount in `~/Onyx` again,
under "localhost" in Finder's sidebar, and nothing said so outside
Settings › Finder. The Onyx file system had been switched off.

**Where macOS keeps the switch.** Not with pluginkit: `pluginkit -m` shows
no election for any FSKit module. fskit_agent keeps the identifiers of the
modules switched on in
`~/Library/Group Containers/group.com.apple.fskit.settings/enabledModules.plist`
(`probeOrder.plist` beside it). It works its list of modules out again
whenever the LaunchServices database changes, and drops the identifier of
a module no copy is registered for — "Removed 1 identifiers" in its log;
`removeBundleFromEnabledModules:` in the binary — and the switch with it.
Once a copy is registered again the identifier comes back as a new module
("Added 1 identifiers"): first in `probeOrder.plist`, switched off.

**What switched it off.** Disks mounted until 14:41:22 on 29 September. At
14:41:49 Finder (DesktopServicesHelper) replaced 0.5.14 with 0.5.15, a
copy dragged from the disk image: it unregistered the old copy, copied the
new one in for five seconds, then registered it. fskit_agent looked in
between. 0.5.15 cleared the last run's disks at 14:42:00 and mounted none
after it: every drive went to `~/Onyx`. The same happened when 0.5.16 was
dragged in at 15:07, the last write of `enabledModules.plist` (which kept
Onyx Dev's `io.onyxfs.app.dev.fs`, and not `io.onyxfs.app.fs`). The in-app
updates to 0.5.17 and 0.5.18 unregistered the old copy first too, but
registered the new one 60 ms later, before fskit_agent looked (some 0.3 s
after a change): they kept a switch that was already off, and could as
easily have lost one that was on. The stale records of old builds
unregistered that evening dropped nothing: `/Applications/Onyx.app` was
registered throughout.

**The updater** now registers the new copy before it lets the old one go
(`UpdateSwap`, OnyxKit: its tests run the script with stand-ins for
lsregister and open), so the identifier is registered throughout. Finder's
own replace cannot be changed; that is what the rest is for.

**Only the person can switch it back on.** On macOS 27.0.1 fskitd sets a
module's switch only for a caller holding Apple's private
`com.apple.private.LiveFS.connection` entitlement. System Settings' File
System Extensions sheet (FSKitModuleManagement) has it — "Incomming
connection, entitled 1" in fskitd's log, then "Call fskit_agent to set
enabled state" — and Onyx, "entitled 0", is refused with EPERM whatever it
does: its Turn On (the undeclared `setEnabledStateForIdentifier` call,
0.5.1) was refused four times with a freshly started fskitd, moments
before the sheet's switch went through. `Received error '(null)', errno 2,
retrieving team ID`, over and over while the Login Items & Extensions pane
is open, is fskitd looking up the team of the pane itself, which has none
— the same from a fresh fskitd — not a sign of anything of Onyx's. On this
Mac the sheet's switch would not take until fskitd was restarted
(`sudo killall -9 fskitd`, which a restart of the Mac also does); then it
did at once.

So Onyx (`FileSystemSwitch`, OnyxKit, and DriveService):

- remembers the switch was on (`onyxfs.switch` in UserDefaults);
- finding it off as it opens, with drives to be in Finder, says so, once
  for each time it is lost: a notice in Notification Center (macOS asks the
  person the first time) with Open System Settings, and a row in the menu
  bar's panel, which stays for as long as drives are in `~/Onyx` because of
  it. Onyx's own Turn On is offered, and tried once by itself after Onyx
  was replaced, only on macOS 27.0, and never again on a build that
  refused it;
- sent to System Settings (the row, the notice, Settings › Finder), asks
  FSKit every 2 s for three minutes whether it is on. The moment it is, the
  drives in `~/Onyx` are unmounted and mounted as disks, each with its icon,
  and "localhost" leaves the sidebar. Still off when the person comes back
  a while later, or at the end, the row adds: restart your Mac, then switch
  it on;
- asks again with each tick, and as the panel, Settings › Finder or Onyx
  comes forward, while drives are in `~/Onyx` because it is off: switched
  on by any way, they are disks within a tick. Nothing is asked while they
  are disks;
- takes a switch turned off while Onyx runs as the person's (Onyx cannot be
  replaced while it runs): it is neither switched back on nor told about;
- says in the same row when the switch is on but a disk would not mount
  (DiskMounter.lastFailure), which Settings › Finder alone said before.

`ship-mac.sh` also unregisters its throwaway build before deleting it:
eleven records of deleted builds were on the owner's Mac.


## Writes (the owner asked for read-write; this is part of this build)

### Who may write
The volume is read-write when the account may change something there, as
`/api/space/filespaces` says: each drive's `can` (`upload`, `edit`, `delete`,
`folders`: drive role editor/owner and the platform role's capability
together) and `library.can` for the library (the role's own, as the web's
upload). A server too old to say leaves a drive's editors and owners, and the
library for an admin only. Otherwise read-only: the bridge reports
it as `volume.readOnly`, the extension refuses changes with EACCES before
asking, and the bridge answers 403 to whoever asks anyway. The mount itself is
never `rdonly` — the role is checked as it is now, so a viewer made an editor
needs no remount, and Finder can still keep its own window files (local-only
names, below) on a drive it may only view. Each operation's own capability (files.edit for rename/move,
files.delete for delete, folders.manage for folders) is enforced by the server
route; a refusal comes back to Finder as EACCES with the server's sentence in
the log.

### Names Finder sees, names the server has
The index shows some folders under names of their own: " (2)" for one that
differs from another only in case, ":" for a "/". Each folder entry keeps the
server's path (`MirrorEntry.serverPath`), and the writer sends that, not the
shown name, to every folder route and as an upload's or move's folder
(`DriveWriter.serverFolder`). Names Finder makes are NFC; the server stores
new names NFC and reaches a folder stored decomposed by its composed name.

Nor does the server keep a space at either end of a name: it trims every
file and folder name (JavaScript's `trim`, lib/folder-ops.js), so "Selects "
would be "Selects" there. The disk makes it so from the start
(`DriveEngine.stored`): a name Finder asks for is made as the server will
keep it, the kernel is told the name it has (`newItemName`, `newName`), and
names compare without those spaces as they do without case — so Finder's
next step, still asking for "Selects ", finds "Selects". Made as asked, the
folder Finder had just made could not be found under that name, and Finder
stopped the copy: "its name is too long or includes characters that are
invalid on the destination volume" (folders named in Frame.io, copied from
Frame.io Drive, often end in a space). macOS's own names are left as they
are — "Icon\r" is a folder's custom icon, not "Icon" — and an AppleDouble
`._` name follows its file's. A name the server refuses (400) is EINVAL.
A folder delete the server refuses because it holds files this account cannot
see (409 `hidden_files`, nothing deleted) is ENOTEMPTY in Finder; a folder
that is not there is a 404, ENOENT.

### Bridge protocol v1 — write endpoints (app side)
All require the session bearer; all 403 with `{error}` when the volume is
read-only or the server refuses. Every path (`path`, `from`, `to`) is held to
the read paths' rules before anything is tried — absolute, no empty, `.` or
`..` segment, no NUL, no name over 255 bytes, none of macOS's own names — or
400: a path that does not parse is no way past the Collections lock.

A `PUT` is refused from its headers, before a byte of the body is written to
this Mac, when it could never be taken: a drive the app last saw view-only
(it notes the flag at the session exchange and on each `/volume` and write),
a bad path (400), or a Content-Length past the spool disk's free space less
1 GiB (507, `errno` ENOSPC). Everything is checked again once the body is in.

8. `PUT /fs/v1/file?path=/a/b.mov` — body: the whole file's bytes, streamed
   (Content-Length known). Headers: `X-Onyx-Mtime: <unix seconds>` and
   `X-Onyx-Btime: <unix seconds>`, the birth time (both optional; Finder's
   in-progress marker, below, is dropped).
   The app writes the body to its own staging area, then answers **at once**
   with `{ "entry": Entry, "generation": n }` — the entry has `pending: true`
   until the upload finishes — and uploads in the background (single PUT or
   multipart, retried, surviving an app restart). If a file exists at that
   path it is a **replacement**: same file id, new bytes. While pending, the
   bytes are served locally by `/fs/v1/data` (entry `local: true`).
9. `POST /fs/v1/mkdir` — `{ "path": "/a/new" }` → `{ "entry": Entry }` (409 if a
   file is in the way; an existing folder is fine).
10. `POST /fs/v1/rename` — `{ "from": "/a/x", "to": "/b/y", "replace": false }`
    → `{ "entry": Entry }`. Files and folders; moving across folders; 409 when
    `to` exists and `replace` is false. With `replace: true` a file at `to`
    gives way: a file still on its way up from this Mac (an app's save — a
    temporary copy, then moved over the document) becomes the document's new
    contents, so it keeps its id; a file already on the server sends the one
    at `to` to the trash, then is renamed.
11. `DELETE /fs/v1/item?path=/a/x` → `{ "ok": true }`. A file → the web's trash
    (the server's trash flag decides, as on the web). A folder → deleted with
    its contents the way the web's folder delete does.
12. `POST /fs/v1/dates` — `{ "path": "/a/x", "btime": <unix seconds> }` →
    `{ "ok": true }`: a birth time set after the file was written, which is
    when Finder sets a copy's (below). Recorded with the upload while it is
    on its way (nearly always), else the server's file is told (`PATCH
    /api/files/[id]` `fileCreatedAt`). New contents for a file already there
    keep its created date, as their upload does. A folder's is not kept.

Entry gains `"pending": bool` (bytes still uploading from this Mac). Entries
never carry `.DS_Store`, `._*`, `.Trashes`, `.Spotlight-V100`, `.fseventsd`,
`.TemporaryItems`, `Icon\r`: those never reach the server (below).

`version` must depend only on the bytes (size + content etag/modified), not
on the storage key or path: a rename or move must not throw away the
extension's cached chunks.

Entry may also carry `"readOnly": true`, sent only when true: nothing may be
made in it, nor it written, moved or deleted, whatever the drive allows. The
app uses it for the **Collections** folder at the top of a drive
(FSCollections): a folder per collection, each holding the files that
collection gathers. Each is the drive's own file shown again, with the same
id and `version`, so the chunk cache and an offline copy are shared. A
missing key is false, so older apps decode unchanged. The extension refuses
writes under it with EACCES (DriveEngine), and the bridge answers 403 to any
write route whose path, or `from`/`to`, is at or under a locked entry
(FSBridge): a move out of a collection would move the real file.
Membership has no change feed of its own. The app fetches the collections
when the drive's top is listed, and a collection's files when it is listed,
then again at most every 30 s while it is being looked at
(CollectionsFolder), and bumps the change feed when either changes. A drive
with a real folder named Collections keeps it; the virtual one is then
called "Collections (Onyx)".

### What the app does for a write (Mac upload engine)
- The server's own routes, with the device's bearer token: `POST
  /api/files/presign` (small files) or `POST /api/files/upload/multipart`
  (create / sign parts / complete — large files, ≥ 64 MiB, parts retried
  individually, resumable after a restart), then `POST /api/files` to
  create the file row; `PATCH /api/files/[id]` to rename/move a file;
  `DELETE /api/files/[id]` to trash it; `/api/files/folders` POST/PATCH/DELETE
  for folders (a folder's delete repeated while the server says `more`).
- **Save-over keeps the file.** Bytes written over a file (or moved over it)
  go up under a key issued for that file (`replaceOf` on presign or multipart
  create), then `POST /api/files/[id]/content { key }` swaps them in: the
  same id, tags, comments and links; new size, hash, version and `seq`;
  previews dropped so a browser makes new ones. A key issued for a new file
  cannot be swapped into another, nor the reverse, so the kind is settled
  before anything is sent: a new job waits 2 s first (UploadQueue.settle),
  long enough for an app's rename-over-the-document to arrive, and an upload
  already under way as the other kind starts again. It waits beside the
  others, not in one of the four slots, so a thousand files copied at once
  settle together and then go as fast as the line takes them, in the order
  they came.
- **Nothing is sent twice.** Once the bytes are in storage their key is kept
  with the job, so a retry only records or swaps. `POST /api/files` is not
  idempotent: asked again after a lost answer it says 409, which the queue
  takes as done (the mirror then has the id). A key that is no good any more
  (403 `not_issued`: over a day old or used; 409 `moved`, `conflict`,
  `changed`) is traded for a new one and the bytes sent again; new contents
  for a file deleted on the web meanwhile (404) become a file of their own
  where Finder has them. Every change to a job is on disk before anything
  is done about it — a line added to `jobs.log`, with `jobs.json` written
  whole only once the log outgrows it, at most once a second — the key
  before the record is asked for. A crash between the two records the key
  again, and the 409 says done; without the key the bytes would go up under
  a new one, "name (2)", as a second file.
- After each change the writer brings the drive's mirror up to date before
  it answers (`DriveTree.refresh`), so Finder, the menus and the web page
  inside the app agree at once. Nothing is taken from the change's own
  response: the mirror is the feed's, from a pass begun after the change
  (`DriveMirror.syncAfterWrite`, below).
- A queue with progress ("Uploading 3 files — 42%" in the menu bar), per
  file retries with backoff, and a failure reported (menu bar + the file
  stays pending, and the error in the log) rather than silently dropped.

### What the extension does for a write
- `createItem(file)` → a local node, bytes in a staging file in the
  extension's own container; `write` fills it; `setAttributes(size)` truncates;
  when the last writer closes it (or on `synchronize`), the extension streams
  it to `PUT /fs/v1/file` and then serves it like any other file. One made
  here and closed empty waits on this Mac instead ("Copying a selection of
  files in Finder", below).
- Opening an existing remote file for writing (not truncating) first fetches
  it whole into staging (copy-on-write), then the same.
- `mkdir`, `rename` (incl. `overItem`), `remove` → the bridge calls above.
  A rename over an item follows rename(2), which the kernel leaves to the
  file system: a folder replaces only a folder, and only an empty one —
  macOS's own files in it count (ENOTEMPTY) — and a file and a folder never
  replace each other (EISDIR, ENOTDIR). The server's replace takes what is
  there whole; before, a folder moved over another took what it held.
- A file renamed or removed while its bytes are on their way to the app
  (the last close comes first, and the send takes a moment) follows once
  they have arrived: renamed on the server then, over what the rename
  replaced — whose new contents it becomes, not a new file with the
  document in the trash — or removed with them. Until it has caught up it
  moves only here, so a second move meanwhile is followed too; the tree
  keeps it where it went, not where it was sent from.
- **Local-only names** (`.DS_Store`, `._*`, `.Trashes`, `.Spotlight-V100`,
  `.fseventsd`, `.TemporaryItems`, `Icon\r`) live only in the extension's
  container; they are never uploaded and never listed by the bridge. They
  carry Finder's hidden flag (`UF_HIDDEN`), as on any disk — which is what
  keeps the Time Machine marker at each disk's root
  (`com.apple.timemachine.donotpresent`, no dot to hide it) out of sight.
- **Finder's -8062** ("an unexpected error occurred") at the end of a copy is
  its copy engine creating the source folder's `.DS_Store` — last, and
  exclusively — in a folder where a Finder window showing it has already
  written one: `File exists` in DesktopServicesHelper's log. It happens on
  any volume without atomic renames (this one, SMB, exFAT), and more here,
  where a copy from a slow source (Frame.io Drive) takes minutes. Every file
  has arrived by then. Finder writes no `.DS_Store` to a volume that is not
  local once `DSDontWriteNetworkStores` is set (com.apple.desktopservices)
  and Finder has been relaunched; this volume is not local.
- **Extended attributes** (Finder info and tags, quarantine, provenance,
  resource forks) never leave this Mac. The engine keeps every one of every
  item in the LocalStore, by the item's path as the volume compares names
  (any case, any Unicode form, without the spaces the server trims), up to
  8 MiB each: E2BIG past that, ENOATTR for one that is not there. Finder
  info is 32 bytes (ERANGE otherwise), and only zeros is none, as on APFS.
  An item renamed over another brings its own and the other's go, as
  rename(2) has it. A new item starts with none, and a new folder with
  none for anything in it, whatever an item deleted on the web left at its
  path. Set to what it already is, an attribute writes nothing.
- OnyxVolume must not implement `supportedXattrNames`. A volume that does
  has "limited" support: FSKit hands the kernel every name it does not
  list, and the kernel keeps those in a `._` AppleDouble file beside the
  item, as on a FAT disk. An older onyxfs answered `[]`, so every attribute
  of every file copied on went to a `._` file (the root's in `._.`), 4 KB
  and several writes for each, and the engine never saw any of them —
  a zip's quarantine among them, which the unzip fallback (`failedUnzip`)
  goes by. The LocalStore takes in what those files held as it opens: each
  becomes its item's attributes and goes, as dot_clean(1) merges them (an
  attribute the item already has is the newer, and stays), and
  `index.json` is written once with the result. A `._` file that is not
  AppleDouble, or names more bytes than it holds (as a crafted one from an
  archive could), is left as it is. That is once for a store: its index
  says it is done (`keepsAttributes`), and after that only a `._` file
  made since — in the log, as an older onyxfs run meanwhile would leave
  it — is looked at, not every one at every mount. An index from before
  has its attributes by the path as it was named; they are made keys then
  too.
- What that costs (AttributeCostTests and LocalStoreBenchTests, release,
  an M5 Max with other work running). Finder copying 2,000 files with
  three attributes each spent 1.46 s in the engine through `._` files and
  0.43 s with the volume's own (0.37 s with no attributes at all), and
  leaves one file of 1.1 MB in the store where the `._` files were 2,002
  of 8.4 MB. The mount that takes in a store from before pays once: 0.2 s
  for 3,000 `._` files, 0.8 s for 10,000. Kept in the index, attributes
  cost every mount after that: 10,000 items with four each open in 52 ms
  holding 13 MB, where 10,000 `._` entries with nothing else open in
  17 ms holding 4 MB — but the `._` files' 40 MB are gone from the disk.
  Once that is done, an open looks at no `._` file but those its log made
  since, and costs what the same index cost before; finding an
  attribute's key costs a rename or a delete about 2 µs.
- On a mounted disk (a dev build of each, its bridge a stand-in, the same
  folders): every attribute query is a call into the extension, some
  55 µs — what a lookup of a name that is not there costs, FSKit's own
  round trip. With `._` files the kernel answered most of them itself,
  from its cache of the `._` names it had not found. So a Finder-style
  listing of 1,000 files (getattrlistbulk with Finder info) takes 100 ms
  where it took 47, and Finder info or the attribute names of 1,000 items
  one by one 55 ms where they took 1.5. Copying 200 files with attributes
  onto it takes 1.8 s where it took 3.0. An older onyxfs mounting the
  store later sees none of the attributes (it looks in `._` files) but
  keeps them, and the `._` files it writes are taken in when this one
  mounts it again (tried both ways).
- **How the LocalStore is written.** Each drive's is in the extension's
  container (`Application Support/onyxfs/<drive id>/local/`): `index.json`
  (every local item's path, blob and date, and any item's attributes), the
  log of changes since it was written (`index-<generation>.log`), and
  `blobs/` for the bytes. A call's changes are on disk before it returns,
  as one line added to the log — what each path it touched holds now,
  about 150 bytes for a `._` file however much the store holds — so a
  crash leaves all of a call's changes or none. `index.json` is written
  whole only once the log has grown past it (and past 256 KB), at most
  once a second, and as the drive mounts, when the log is folded in. Each
  `index.json` names its log: one left beside an `index.json` written
  since — by an Onyx from before the log, which reads and writes
  `index.json` alone — is not read back over it, or what that Onyx removed
  would come back. A blob is removed only once the line that lets go of
  it is on disk. What is in a folder, or under a path, is found through
  the folders it is in, so a real file renamed or deleted (the store has
  nothing of it) costs the store nothing.
  Neither file is fsynced, as before: the extension stopping — a crash,
  `kill -9` — loses nothing written, and a power cut may lose what the
  disk had not written yet. An Onyx from before the log, run after this
  one, sees only `index.json`, without what the log held since.
  Written whole on every change, the index cost 20–30 ms a change in a
  store of 10,000 `._` files (1.6 MB) — four changes for each `._` file a
  copy makes — and was the extension's hottest path during a big copy. A
  change now costs 8–170 µs at any size, most of it the blob's own file
  calls (`LocalStoreBenchTests`), and `index.json` is written whole about
  once in as many changes as the store has entries (14–24 ms at 10,000).
  The mount pays for it: at 10,000 entries the store opens in some 20 ms
  with no log (15 ms before; 5 of it finding each item's folder), and in
  some 100 ms with a log just short of being folded in, read back and
  folded in as it opens. It holds some 450 KB more for the folders.
  A save put off and done now and then would cost as little, but a crash
  inside the wait would lose the `._` files made in it, and with them the
  quarantine flags and Finder tags they hold.
- **Finder's Trash**: the volume has none — making `/.Trashes` is refused
  (EPERM), so Finder offers "Delete Immediately", and the delete goes to the
  web's trash (the server's `trash` flag decides, as for the web's Delete).
  It is restored from the web; a Trash on the disk would have been a second
  copy of the web's, kept in step with nothing.

### Keeping them the same
The app syncs a mounted drive's mirror every 5 s while anything is
happening — a change made here, one the server showed, an upload on its
way, the Onyx window open — in the last minute; every 30 s after that, and
every minute once ten have passed with nothing (DriveService.tickPace, one
timer with a tenth of its wait as tolerance). Drives sync four at a time.
Each pass sends back the tag of the folder list it holds (`foldersTag`), and
the server leaves the list out while it still matches (lib/sync-scope.js),
so a quiet pass is a few hundred bytes. The bridge's `changes` long-poll
carries each change to the extension, which invalidates listings and the
kernel's cache for changed files (`KernelCacheCoherencyAction.revoke` /
`.invalidate`).

A file written here is listed as pending (served from this Mac) until the
mirror shows that change itself — its id, and an entry at least as new as
the server's `updatedAt` for the change — not merely a file by that name;
otherwise a save could briefly read back its old bytes.

**A change made here is not undone by a look from before it.** On 0.5.27
every TextEdit save on a drive failed so (below), and any rename could: a
listing older than the rename came back in the same millisecond as it.
Two things let it:
- *The app answered before its mirror had the change.* The writer's
  refresh joined a sync already under way, which had asked the server
  before the change, and the bridge's next listing showed the drive as it
  was. A refresh after a mkdir, rename or delete now takes a pass begun
  after the change (`DriveMirror.syncAfterWrite`): one under way is waited
  out and one more runs after it, shared by every change that asks
  meanwhile, so a burst of Finder's mkdirs costs one pass more, not one
  each. A sync after an upload finishes (`syncSoon`) still joins: the file
  is listed from this Mac's copy until the mirror has it.
- *The extension merged a listing asked for before a change it made.* The
  old name came back as a new item (EEXIST for whatever moved there next)
  and the renamed one was dropped (ESTALE in the kernel). The engine now
  keeps the names it is changing on the server — a rename's two, a
  remove's, a file's while it is sent, and the name the server still has
  a set-aside document under — and when each change ended
  (`DriveEngine.nameChanges`), for as long as a listing of their folder is
  out. Such a listing says nothing of a name changed after it was asked
  for, or being changed still: the name stays as this Mac has it. The rest
  of the listing is taken as it came, so nothing is thrown away and
  nothing is listed again for it. A folder this Mac moved, or is moving,
  that its own listing finds gone is somewhere else, not empty: what it
  held stays, and it is listed again where it is.

Measured on 2026-10-30, in a simulated Finder copy of 40 folders with
uploads syncing the mirror about once a second (passes of 100 to 250 ms):
before, 1 to 6 of the 40 refreshes answered without their own folder;
after, none did, for 4 to 8 passes more (40 to 45 became 45 to 50) and 3
to 10% more time. In the engine (release build): a rename among 2,000
files costs the same as before (1.72 ms), re-listing 10,000 files is within
noise (11.5 ms), and a thousand moves out of a folder while its listing
was out left a thousand old names in it before and none after, merged in
0.4 ms, with no listing more.

### Copying a selection of files in Finder
The owner: "copying or moving large amounts of files into or out of onyxfs i
get errors and incomplete transfers." On 2 November two copies of photos
from an SMB share into a drive, some 300 and 150 at a time and 20 to 50 MB
each, stopped with "an item with that name already exists" (dupFNErr,
`kWriterCreateItem` in DesktopServicesHelper's log). They left 119 and 148
files on the drive empty, on the web too. The videos copied beside them
arrived whole, as did 40 of the photos copied back out.

- **What Finder does.** Watched on a test disk (the 0.5.27 extension against
  a stand-in bridge): given a selection of files, Finder first makes every
  one of them, empty, and closes it (40 in 2 s). Then, file by file, it
  removes the empty one and makes the file in its place. The last one it
  writes into instead, and so it does with any whose remove fails. A folder
  dragged whole makes no empty files: only the folder, then each file as it
  comes.
- **What that cost.** Each empty file went up as it closed. It became a file
  on the server, then went to the web's trash as Finder removed it, and then
  the file itself went up: three server writes for each, with a delete's
  round trip (about 0.5 s) between every two files.
- **Why the copy stopped.** A listing that still had a deleted empty file
  brought it back, so making the file in its place was refused (EEXIST): the
  app's mirror a pass behind (`syncAfterWrite`, above, is the app's side of
  that) as the change feed listed the folder again. Finder then stops the
  copy and leaves the files it had not reached empty. It removes none of
  them, where on the Mac's own disk it leaves none.
- **Now** (`DriveEngine.heldEmpty`): a file made here and closed with
  nothing in it stays on this Mac. Removing it asks nothing of the server,
  which never had it, so no listing can bring it back; written, it goes up
  once, with its bytes. An empty file nothing comes for — a `touch`, or what
  a stopped copy left — goes up once nothing has been changed on the disk
  for 30 s (`emptyFileQuiet`), or as the volume goes. A sync does not send
  it: one can come in the middle of a copy. One sleeping task waits, and
  only while something is held. One moved over a file the server has (an
  app saving an emptied document) is sent first, so it becomes that file's
  new contents, as before.
- **Known limits.** A file the web gives the same name while one is held
  is emptied when the held one goes up, as any copy made here replaces
  what it lands on; it takes a stopped copy, or a `touch`, and that upload
  within the same half minute. Quitting Onyx unmounts its disks by force,
  so an empty file made in the last 30 s may not reach the web; empty
  files used to go up as they closed.

Measured on 2026-11-03 with a signed dev build on the test disk, its
stand-in bridge taking 0.5 s for a delete as the server does. A Finder copy
of 40 files of 3 MB took 33 s on 0.5.27, with 80 uploads (40 of them empty)
and 40 deletes; now it takes 10.2 s, with 40 uploads and no delete. Then a
deleted file was kept listed for 1.5 s after its delete, with the folder
listed again at once, which is what stopped the owner's copies: 0.5.27
stopped at the first of 12 files and left the other 11 empty, and this
build copied all 12. A file made with `touch` went up 32 s later, and one
made just before an eject went up with the eject.

### Copying thousands, and Replace
The owner, on 3 November, still on 0.5.27: "still having issues when
copying large quantities of files or overwriting files." Folders of photos
copied from an exFAT card onto folders already in Portfolio's Models
stopped twice with an I/O error (ioErr in DesktopServicesHelper's log):
once making a folder (15:23), once as Replace deleted a file (15:43). Each
time a call from the disk to the app had waited out the extension's 30 s.

- **The bridge's comparison.** Every answer the bridge gives reads the
  drive through FSChangeLog, which compares the tree before and after each
  change to say which listings moved — and every file Finder closes, and
  every upload done, is a change. The comparison looked for each folder's
  files on their way among all of them, and placed each into its listing
  from the top. With 618 on their way into Portfolio (1,715 files, 366
  folders) a change cost 0.11 s; with 2,000, 0.34 s; a 20,000-file drive
  with 3,000 on their way, 2.5 s. At 15:55, with the 618, the app spent
  86% of a core there, every answer queued behind it: not yet for 30 s,
  but for longer the bigger the copy. Now the overlay is filed by folder
  and by id once for each set of files on their way (DriveWriter keeps it
  until one comes or goes), a listing merges the mirror's and the
  overlay's in one pass, and a change that moved only the overlay compares
  just the folders it touched (FSView.changedFolders; MirrorIndex.isSame
  says the mirror did not move): 0.7 ms, 3 ms and 4.6 ms. When the mirror
  moved, the whole tree: 13, 16 and 71 ms. Release builds, the shapes
  FSViewScaleTests lays out.
- **The main thread.** Every change a disk made — a file closed, a folder
  made, a delete — asked the app's main actor whether the drive may be
  written (`onyxfsVolume`), and brought the mirror up to date through it
  (`syncForWrites`). Twice on 3 November the main thread stopped (the web
  view's quarter-second ticks stop with it): from 15:22:49.5 to 15:23:20.9,
  and from 15:42:48.0 to 15:43:18.8. Each time it went on within 20 ms of
  the extension giving up on a change after its 30 s, so it was waiting on
  that change, which was waiting on it. Meanwhile every disk's changes
  waited, the other drives' too (their `/fs/v1/volume` took 21 s). The
  first was the folder Finder was making: on the server at 15:23:03, then
  held at its mirror's refresh. The second was Replace's delete. Both came
  back to Finder as ioErr. What the main thread was doing is not known: the
  one read of a disk on it in Onyx's own code is DiskIcons', the disks'
  icons read with every drive list (every five minutes, and as the menu
  bar's panel opens). Now a disk's figures are kept where the bridge's
  threads read them (`onyxfsVolumes`, brought up to date as the drive list
  comes and the cache's limit moves), a change's refresh runs off the main
  actor (`syncAfterChange`), and so does the read of the icons. Of what the
  bridge answers, only a disk's icon (`/fs/v1/icon`, once as it mounts)
  still asks the main actor.
- **The network.** From 15:21:40 the app's connection to the server
  stalled for some 80 s (SYN after SYN retransmitted on the VPN's tunnel),
  and the folder above waited 13 s of it for the server. Writes now wait
  180 s (`FSBridgeClient.writeTimeout`), on connections of their own: the
  app's call to the server may wait 60 s, and the mirror up to two passes
  after it. The bridge sets no deadline of its own while it answers
  (DAVServer.idleTimeout).
- **The disk's own store.** Through the owner's copy, the store the
  extension keeps of macOS's files (LocalStore) wrote its whole index for
  every change to one — 470 KB for Portfolio's 3,300 `._` files — and cost
  the extension a fifth of a core. That slowed the copy; it did not stop it.
- **Known limits.** A call to the server with no answer in 60 s
  (URLSession's default) still fails the change: the app does not ask
  again, as a rename or delete asked again after a lost answer could not
  tell it had already been made.

### A copy's birth time
Finder copying into a file sets its birth time to 1984-01-24 08:00:00 UTC
(Unix 443779200, `BirthTime.busy`) while it writes — Finder's "in use"
marker — and to the original's only after the last close. Seen on
2026-11-03, logging `X-Onyx-Btime` in a stand-in bridge: 0.5.27 sent the
marker with the bytes as the file's created date, so the web showed every
file copied over an existing one ("Replace") as made in January 1984, sorted
it oldest, and every Mac mounting the drive read the marker back. The real
date, set after the close, went nowhere in any copy.

Now the disk shows the marker to Finder and never sends it (the engine, the
client, the bridge and the server's `fileDate` each drop it); the birth time
set after the close follows the bytes (`DriveEngine.send`, then
`/fs/v1/dates`). Rows recorded with the marker read as having no created
date (`shapeFile`), so the web shows when they were added. Their column
still holds it, and the listing's created sort still puts them in 1984.

### Where it lives
- App: `OnyxKit/FS/` (FSBridge, FSResponder, MirrorFSSource),
  `OnyxKit/Uploads/` (UploadQueue, DriveWriter, APIUploadTransport),
  `OnyxKit/API/Writes.swift`, `OnyxMac/Bridge/` (DAVServer spools a PUT's
  body to disk; DriveService wires a drive's bridge, writer and mount).
- Extension: `OnyxFS/` (the FSKit glue; EngineFactory connects a resource
  URL), over `OnyxKit/Sources/OnyxFSCore/` — DriveEngine and EngineVolume (the
  tree, writes, local-only names), ClientBridge (DriveEngine's bridge over
  FSBridgeClient), FileReader and ChunkStore (streaming and its cache).
- Tests: OnyxKitTests (bridge, writer, queue), OnyxFSCoreTests (engine,
  client, cache, reader), and OnyxFSIntegrationTests — the engine against the
  app's real bridge over the wire protocol, in process.


## The drive's icon

Each disk has an icon of its own, in the logo's style. It is the near-black
tile of the ONYX FS icon (`public/onyx-mark.svg`), with the drive's initial
on it. The initial is set the way the logo sets its letters, thin and wide,
and it is in the drive's own colour, the same colour as the dot beside its
name on the web. That colour plays the part the logo's cyan plays in "FS".
Photos is a magenta `P`, Videos a green `V`.

Colour alone would not be enough. The web has seven colours, so drives share
them: on the owner's Mac, Videos and Memories are both the same green. The
initial is the name's first letter or digit. A name with neither shows its
first other sign, an emoji say. The library's disk is the app's own icon,
the ONYX FS mark. A drive whose colour the server did not send has its
letter in the logo's cyan.

- **The colour** comes from the server: `GET /api/space/filespaces` gives
  each drive a `color` (`#RRGGBB`). `driveColorHex` in `lib/drive-color.js`
  resolves the drive's `DRIVE_COLORS` entry against the brand's palette the
  way the browser does: a mix in OKLCH, mapped into sRGB as CSS Color 4 maps
  a colour it cannot show. A white-label palette colours its own disks. The
  app lightens a colour too dark to read on the tile (under 4.5:1, as the
  web's dark scheme does).
- **The icon** is drawn by the app (`DriveIcon`, OnyxKit). It is an .icns of
  PNGs from 16 to 1024 px, each drawn at its own size on macOS's icon grid.
  The initial is in the system face, expanded: light at 256 px and up, and
  heavier as the size drops, down to semibold at 32 px and below, where a
  thin stroke would be lost. A letter too wide or tall to fit is made
  smaller. The library's disk draws the app's own icon (`AppIcon.icns` in
  the bundle) on the same grid, since the icon itself fills its whole canvas.
  Each colour-and-initial pair is drawn once, in 13–24 ms, off the main
  thread, then served from a cache that holds a few hundred KB per pair.
- **The bridge** serves it:
  12. `GET /fs/v1/icon` → `image/icns` bytes, or 404 when the drive has none
      (as an app from before icons also answers).
- **The extension** fetches it as it connects, before the volume is handed to
  FSKit (EngineFactory). `LocalStore.placeVolumeIcon` puts it where macOS
  looks for a disk's own icon: `/.VolumeIcon.icns`, plus Finder's
  custom-icon flag (kHasCustomIcon, 0x0400) in the root's Finder info. That
  is the `com.apple.FinderInfo` attribute of `/`, which the kernel asks the
  volume for (above): 32 bytes, Finder's flags big-endian at offset 8. Only
  the flag is set; whatever else Finder keeps there stays. An older onyxfs
  put the flag in the root's `._.`, where the kernel looked while this
  volume's attributes were AppleDouble; the store takes that in as the
  root's Finder info, so a disk keeps its icon across the update. The icon
  file is a local-only name: never uploaded, never listed by the bridge,
  hidden in Finder.
- **The person's icon wins.** The store remembers the SHA-256 of the icon it
  placed. An icon at the root with other bytes is the person's (Get Info ›
  paste) and is never replaced. One that is removed comes back at the next
  mount, as the disk's own. A new drawing, from a new design or a new colour,
  replaces the old one at the next mount.
- **It follows the drive while mounted.** A drive given a new colour or name
  on the web gets its new icon at once, not at its disk's next mount: the app
  sets it as any app sets an icon (`DiskIcons`, `NSWorkspace.setIcon`, which
  writes `/.VolumeIcon.icns` through the disk and which Finder shows at
  once). The drive list that brings the change is asked for again when the
  menu bar panel opens (if older than 10 s), when Onyx comes forward (30 s)
  and every five minutes (`AppModel.refreshIfOlder`). The same rule holds:
  only an icon that is the app's is replaced — the extension's, as drawn now,
  or the last one set this way, whose bytes are remembered in UserDefaults
  (`diskIcons`, with the drawing they were of) — so the person's own stays.
  The volume's name is still the one it mounted with; a renamed drive's disk
  takes its new name at its next mount.
- **In Finder's sidebar.** Finder lists a volume under Locations by itself
  when it arrives as a disk or a server does, and never lists an FSKit
  volume: its record of every volume it has shown (the Locations list,
  `com.apple.LSSharedFileList.FavoriteVolumes`) held the owner's external
  disks, installers and Frame.io Drive's shares, and no Onyx disk. So each
  disk is added to that list as it mounts (`FinderSidebar`, as Frame.io Drive
  adds its own) and taken off when it is turned off in Onyx or ejected; one
  that is only unmounted (quitting, signing out) keeps its place and shows
  again when it is back. LSSharedFileList is deprecated since macOS 10.11 and
  still how the list is kept; its "last" position is the sentinel `0x2`,
  which Swift would retain as an object, so an entry goes after the list's
  last entry instead.
- **Not on NFS.** Drives mounted the other way, the rclone NFS mounts in
  `~/Onyx`, keep macOS's generic network-volume icon. macOS reads no Finder
  info over NFSv3: a root's `._.` and a file's `._name` are both ignored (tried
  with rclone's NFS server). Only a disk of its own can carry an icon.

## Activity

The owner asked for a live view of what the drives are moving, like a
network monitor's: download, read and write, each a figure and a graph —
and then for it to be always in sight. It is a bar along the foot of the
Onyx window (`ActivityBar`) with four: **Download** (from storage to this
Mac), **Upload** (back), **Read** (what apps read from the disks) and
**Write** (what apps wrote to them), in megabits a second, each over the
last minute; and, at its end, the window's downloads. Settings › General
and View › Show Activity hide it (`showsActivityBar` in UserDefaults). The
menu bar item's panel (`MenuPanel`) shows the same four, as tiles two by
two, above what is on its way and the drives — each with its disk's icon,
drawn by the same `DriveIcon` the extension puts on the disk.

- **The extension counts** what only it sees (`TransferMeter`, OnyxFSCore):
  bytes the engine hands the kernel for a read, bytes a write gives it, and
  every byte storage sends (`FSBridgeClient.storageGET`, a range asked again
  included: what the network carried). macOS's own files (`.DS_Store` and
  the rest) never leave this Mac and are not counted. Reads the kernel
  answers from its own cache never reach the extension, so neither are they.
- **It tells the app** about once a second while anything moves:
  13. `POST /fs/v1/activity` — `{ "read": n, "download": n, "write": n }`,
      bytes since the last report; a field left out is 0. 200
      `{ "ok": true }`; 400 for anything that is not that (a negative, or
      past a tebibyte). Any session reports, a read-only disk's included.
      `"cache": n` rides along: what the disk's chunk cache holds now, its
      own running total (`ChunkStore.stats`), sent once as the disk mounts
      too. Settings › Storage shows it with nothing walked.
  Counting is a lock and an add on the read path. The first bytes after a
  quiet spell start one report loop, which ends by itself once a second has
  passed with nothing new, so an idle disk sends nothing. A report the app
  does not answer (an older app: 404) is dropped, not retried.
- **The app adds its own**: what an upload sends (`APIUploadTransport`,
  each `didSendBodyData`), what fetching an offline copy receives
  (`FileDownload`) and what the window's downloads receive (`WebDownloads`,
  looked at once a second while one runs), into `TransferLog` (OnyxKit): a
  ring of one-second buckets, five minutes long. Adding is a lock and an
  add; nothing runs to keep it.
- **The bar and the panel read it** once a second from when bytes start to
  move until the graphs are flat again, and not at all in between: the first
  bytes after a quiet second wake the one clock they share
  (`TransferLog.onWake`, called outside the lock; `AppModel.activity`), which
  stops itself once the log has been quiet for as long as a graph shows, and
  when the last view showing the graphs goes (`attach`/`detach`). Always on
  screen, the bar costs nothing while nothing moves. The same wake keeps
  Onyx out of App Nap while bytes move, looking every two seconds whether
  they still do (`WorkActivity.poke`, DriveService), so a disk read or
  written with the window out of sight is served at full speed.
  Each graph is its last 60 whole seconds, each averaged with its
  neighbours, since a disk's once-a-second reports can land two in one
  second and none in the next. The figure is the average of the last three.
- **Downloads.** The web's Download buttons are links the web view saves
  into Downloads (`WebController`, then `WebDownloads`, their delegate).
  They used to run unseen — the owner clicked a 232 MB video three times and
  got three copies. Now each shows at the bar's end the moment it is clicked
  (the newest under way, the rest behind "+2"): its name, how far it has got
  and how long is left, then Show in Finder once it is done. A click on one
  already under way shows that one instead of saving it twice. What a
  download that did not finish wrote is deleted — stopped, failed, or cut
  short by quitting — since WebKit leaves it under the file's own name,
  where it would pass for the file; Try Again asks for it afresh.
- **Not seen:** the rclone NFS mounts in `~/Onyx` (macOS 26 and older, or a
  disk not yet allowed) read storage themselves; the bar shows nothing of
  them.

## Archive Utility

The owner double-clicked a 376 MB zip downloaded from the internet in a
drive and got "Unable to expand … (Error 1 - Operation not permitted.)" —
after Unzip Here (Finder's menu, `Unzipper`) had shipped for exactly that.

- **Why it fails.** Archive Utility's ArchiveService may hand on access
  (`file-issue-extension`) only under its TMPDIR and a volume's own
  `/.TemporaryItems` (`com.apple.desktopservices.ArchiveService.sb`). It
  finds its scratch folder with `NSItemReplacementDirectory`, which never
  answers `.TemporaryItems` on a volume without `MNT_LOCAL`, and FSKit gives
  a URL-mounted volume none: it unpacks into `.ArchiveServiceTemp.sb-…`
  beside the zip instead, and cannot then mark that folder with the zip's
  quarantine. A zip with no quarantine unzips; one from the internet never
  does, whatever its size. The same holds on SMB.
- **What it does, step by step** (watched in the folder): makes the
  scratch folder (local-only, `LocalOnly`); claims the result's name beside
  the zip — the zip's one item, or a folder named after the zip, " 2" past
  a name taken — as an empty folder, or an empty file for a one-file zip;
  unpacks into the scratch folder; then either moves what it unpacked out
  into the placeholder (it worked) or throws the scratch folder away and
  shows Error 1. Once its error is closed it quits, and removes its
  placeholder by name (the owner's run left none).
- **The disk tells the app** (`DriveEngine`): while a scratch folder lasts
  it keeps the names unpacked at its top, what is made beside it, and
  whether anything unpacked was moved out into the drive. When the scratch
  folder goes with nothing moved out, and a zip beside it carries
  `com.apple.quarantine`, it says so — after the remove has answered:
  14. `POST /fs/v1/unzip` — `{ "folder": "/Footage", "zips": ["c4.zip"],
      "unpacked": ["Walmart Ad Videos"], "unpackedCount": 1, "placeholders":
      ["Walmart Ad Videos"] }`: the zips there from the internet; the names
      unpacked (at most 100) and how many; and what was made beside it that
      is still empty and named as the result would be. 200 `{ "ok": true }`;
      400 for a folder that is not an absolute path in the drive, a name with
      "/", "." or "..", or counts out of reason; 403 for a drive this account
      may only view. An older app answers 404, and it is dropped.
  Nothing is tracked while no scratch folder exists.
- **The app unzips it** (`UnzipService`, OnyxMac): the zip is the one whose
  top, as `tar -tf` lists it (zipinfo turns "Ñ" into "?"), is what was
  unpacked — none or two alike, and a notification says to use Unzip Here.
  It says it will unzip it, then waits for Archive Utility to quit
  (NSWorkspace; at most ten minutes): until then Archive Utility could
  still remove its placeholder by name, which is the name the result lands
  under. A placeholder still there then, and still empty, goes (rmdir, or a
  file of no bytes), and the zip is unzipped as Unzip Here does it, in the
  same queue. A notification says where it landed.
- **rmdir.** Finding this showed `rmdir` on a disk took a folder with
  files in it: the kernel leaves the emptiness check to the file system,
  and the server's delete takes a folder whole. A folder is now removed
  only when it is empty, macOS's own files in it included (ENOTEMPTY).

## Saving from a sandboxed app (TextEdit, Preview, Pages)

On 0.5.27 every TextEdit save on a drive failed ("couldn't be saved") and
left the document under a name like `Report.rtf.sb-d22dcccc-MMh3N9`, its own
name gone (ESTALE). Watched on a disk (2026-10-30), twice, the second time
with nothing else looking at the folder.

- **What NSDocument does.** A disk has no item replacement folder (no
  `MNT_LOCAL`, above) and no atomic swap (FSKit refuses `RENAME_SWAP`), so
  a sandboxed app saves through the names the App
  Sandbox lets it write beside a document, `<name>.sb-<8 hex>-<6>`
  (`LocalOnly.isSafeSave`): it writes the new copy into a folder of that
  name, renames the document to another, moves the copy into the
  document's place, then removes the one set aside and the folder.
- **Why it failed.** Done on the server, the rename that set the document
  aside took about a second, and a listing of the folder the change feed
  set off meanwhile came back in the same millisecond as it, older than
  it. Merged after the rename, it put the document's name back and lost
  the one set aside: the copy could not be moved in (EEXIST) nor the
  document put back (ESTALE), and no further rename reached the app (the
  extension's own network log shows each request's size and answer). Had
  it worked, every save would have made a new file and sent the document,
  with its comments and links, to the trash.
- **What the disk does now** (`DriveEngine.setAside`). The folder for the
  copy is this Mac's, as `.TemporaryItems` is. The document set aside
  stays where it is on the server: on this Mac it is a hidden stand-in,
  read from the server and never sent, and the server's file is not
  listed at its own name meanwhile. The copy moved into its place goes up
  to the document's path (`PUT /fs/v1/file`), so it is a new version of
  the same file. The server is asked for that one thing — no folder, no
  rename, no trash. A save that fails and puts the document back asks the
  server for nothing; a document set aside and then removed with nothing
  in its place is removed, as on any disk. A file with changes still on
  their way to the server is not set aside (EBUSY), and the save fails
  with the document as it was.
- **Not this Mac's.** A folder set aside (a package document such as
  `.rtfd`) is still the server's own rename. A `….sb-…` item the server
  already has (one a failed save left) is listed as the drive's, and can
  be renamed back.
- **The race itself** is closed for every rename since, the package's
  included (Keeping them the same): a listing from before a change no
  longer undoes it. Setting the document aside still matters — the save is
  one `PUT`, and the document keeps its id, comments and links.

## Thumbnails

The owner: "Thumbnail generation is not happening fast enough" — seen on the
iPhone, for videos straight from an action cam: 4K at 60 fps, often HEVC,
hundreds of megabytes to several gigabytes each.

Only a browser made thumbnails: as it uploaded a file, or later, in the
background, while someone who may change the file had the web open
(lib/thumbnail-client.js). A file that came another way — copied onto a
drive in Finder — waited for that, and a browser drawing a frame of a
multi-gigabyte 4K HEVC master over a presigned link is slow when it works
at all. The phone only shows thumbnails that exist. So Onyx for Mac makes
the ones that are missing, exactly as a browser would have made them.

- **Which files.** The browser's rules (lib/thumbnail-client.js), with what
  this Mac can decode: a video AVFoundation opens, or an image ImageIO
  decodes — HEIC, TIFF and camera RAW included, which a browser often cannot
  draw, so they kept their placeholder. It makes them for
  - each file it uploads (`UploadQueue`), from the bytes still on this disk,
    the moment the server has the file — a new file, or new contents for one
    saved over, whose old pictures the server has dropped;
  - the files of the drives it syncs (in Finder, or kept offline) that have
    no thumbnail; and a video whose thumbnail may be one of the old 480px
    ones: it has no smaller sizes, and a look at it (`Poster.isUndersized`)
    decides. An image's old thumbnail is left to the browser, which remakes
    it when someone looks at it: an image is read whole to draw it, and a
    library's worth of photos would be a download of the library. An image
    over 50 MB is never decoded, as on the web.
  Only in a drive this account may change (the drive list's `can.edit`); the
  server checks each file anyway.
- **Knowing which lack one.** The feed already carries each row's
  `thumbnailKey`, `thumbSizes` and `posterKey`. The replica keeps three bits
  of them per file (`ReplicaFile.previews`, `FilePreviews`), not the keys: a
  hundred thousand files' keys would be megabytes held for one yes or no. A
  thumbnail made later moves the row's `seq` and nothing Finder lists, so it
  comes back as `Replica.Diff.previews`, not `updated`: the index is not
  rebuilt, the disks' long-polls are not woken, and the replica is written
  with it at most every five minutes (`previewSaveInterval`) — the cursor on
  disk waits with it, so a relaunch fetches what was not written. A replica
  saved before the bits existed is fetched again from the start once,
  beside the tree Finder shows (as after a change of access), and swapped in
  whole.
- **Each file** (`ThumbnailWorker`, OnyxKit):
  1. `GET /api/files/<id>`: still missing? In the bucket? A thumbnail it has
     now is looked at: an old small one is made again, a newer one kept.
  2. `GET /api/files/<id>/thumbnail`: a 204 when this account may record
     one, asked before anything is downloaded or drawn, as the browser asks.
  3. The frame: `Poster.posterTimes` (a tenth in, at least a second, then a
     quarter and halfway, then `laterPosterTimes`), passing over a black,
     white or flat frame (`Poster.isBlank`, the web's luma test on a copy
     48 pixels wide). AVFoundation reads a presigned link a range at a time,
     and each moment is taken at the nearest keyframe within half a second,
     so a try is one frame read and decoded. All blank: no thumbnail, as on
     the web, rather than a black one kept for good.
  4. The pictures, at lib/poster.js's sizes (`Poster`, its tables checked
     against numbers lib/poster.js computed): the large one (a video's
     player poster, 1920 on the long edge; an image's preview, 2400), the
     grid thumbnail, then sm and xs, each drawn from the one before and each
     step at most halving. The decoder draws the first step itself, so a 4K
     frame is never held at 4K. For a 4K clip: 1920x1080, 1024x576,
     683x384, 213x120. And the placeholder a tile shows until they load
     (`Placeholder`, lib/placeholder.js): the smallest again, 24 on its
     long side (24x14), as a JPEG at the browser's quality. ImageIO's JPEG
     that small is mostly not picture — Exif and Photoshop segments, a
     colour profile for anything not drawn in sRGB, and the standard
     Huffman tables — so `TinyJPEG` writes it again without them, with
     tables made for its own symbols: the same pixels, some 500–820
     characters as a data URL where ImageIO's would be 1,100–1,250 once the
     server had taken the segments off. It is kept only when it decodes to
     exactly ImageIO's picture. A transparent picture has none (a JPEG would
     put it on black), and a thumbnail from before placeholders gets none
     from the Mac: a browser draws that one from the row's smallest picture
     when its tile comes into view, and the Mac downloads nothing for it.
  5. `POST /api/files/presign` with `{ thumb, sizes }` and `{ poster }`: the
     server names the keys. The PUTs carry the type and the Cache-Control it
     asked for. A sibling or a poster that does not land is left out, as on
     the web.
  6. `PUT /api/files/<id>/thumbnail` with `thumbnailKey`, `posterKey`,
     `thumbSizes`, `media` (width, height, duration) and `placeholder` (its
     data URL): the server deletes what it replaces and moves the file's
     `seq`, so the web, the phone and every Mac pick it up as they would a
     browser's.
  A file just uploaded skips the first step: it is new, and its bytes are
  here (a hard link keeps them after the queue lets go of its copy).
- **Format.** WebP where this Mac's ImageIO can write it (asked at run time,
  `CGImageDestinationCopyTypeIdentifiers`); JPEG otherwise — the server's
  other format, and what Safari sends. macOS 27 reads WebP but cannot write
  it, so today it is JPEG at the web's JPEG quality. A picture with real
  transparency is left to a browser that writes WebP: JPEG would put it on
  black.
- **Pace.** One file at a time, at utility priority, holding only that file's
  pictures. No polling: the worker is woken by a drive's pass that brought a
  change (DriveService hands it the pass's diff; a drive opened afresh is
  looked at whole once) and by an upload finishing. A job has three minutes.
  What came of each file is kept per account (`ThumbnailLedger`, in
  Application Support/Onyx/Thumbnails): a failure waits an hour, then twice
  as long each time up to a week; a file this account may not change, or
  that cannot be drawn, a week — the browser's own wait; a thumbnail kept,
  half a year. While one waits, one timer is set for the soonest; with
  nothing due, nothing runs. A server that does not take a thumbnail from
  the Mac (the thumbnail route used to take only a browser's session) is
  asked once, and nothing more is tried until the next sign-in.
- **The switch.** Settings › General, beside the transcripts: "Make
  thumbnails on this Mac", on unless turned off. Sign-out and quit stop it;
  the file in hand is dropped, never half-recorded.
- **Measured**, a 752 MB 4K60 HEVC clip (100 Mbps, 60 s, its index at the
  end, as a camera writes it): 0.03–0.14 s from this disk; over a link 80 ms
  away at 100 Mbit/s, about 0.55 s in five range requests, some 1.3 MB read.
  Up: about 235 KB of JPEG (grid 52 KB, sm 28 KB, xs 6 KB, poster 150 KB).
  A placeholder, drawn from the xs: about 0.2 ms, and 370–600 bytes on the
  photos and clips it was measured on.
