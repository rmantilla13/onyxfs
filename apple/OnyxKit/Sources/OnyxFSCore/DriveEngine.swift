import Foundation

/// Everything an onyxfs volume does, without FSKit: the extension's
/// OnyxVolume only translates the kernel's calls into these (VolumeEngine).
///
/// The tree is the bridge's (the app's mirror of the drive), fetched a
/// folder at a time and kept until the bridge says that folder changed —
/// on the web, or from another Mac — or for a few seconds at most. Each
/// path has one id for as long as the volume is mounted, and keeps it
/// through a rename (the kernel's handle on a file follows the file).
///
/// Next to the drive's own items, three kinds of things live only here:
/// - files being written: bytes in the StagingArea until the last close,
///   then handed to the app (which uploads them); listed at once, pending;
/// - macOS's own files (LocalOnly: .DS_Store and the like), kept in the
///   LocalStore and never uploaded;
/// - extended attributes, for every item, in the LocalStore too.
///
/// The Trash: `.Trashes` cannot be made on the volume, which is how Finder
/// learns a volume has no Trash and offers to delete at once instead — and
/// "at once" here is the web's own trash, where it can still be restored.
public actor DriveEngine {
    public static let rootID: UInt64 = 2
    /// A folder's listing is asked for again after this long even if the
    /// bridge said nothing (the change feed is the real signal).
    static let listingTTL: TimeInterval = 10
    /// How long nothing must have been changed on the disk before an empty
    /// file made here goes up (`heldEmpty`): longer than any pause in a copy.
    public static let emptyFileQuiet: TimeInterval = 30

    struct Node {
        var id: UInt64
        var parent: UInt64
        var name: String
        var path: String
        var isDirectory: Bool
        var size: UInt64
        var modified: Date
        var created: Date
        var fileId: String?
        var version: String
        /// Its bytes are on this Mac (kept offline, or still uploading): read
        /// through the app, not cached a second time.
        var local = false
        /// Locked by the app whatever the drive allows: nothing is made in
        /// it, and it is not written, moved or deleted (BridgeEntry.readOnly).
        var readOnly = false
        var localOnly: Bool
        /// Set aside by a safe save (setAside): the drive's file at this
        /// path, which the server still has there. Local-only and hidden,
        /// read from the server, never sent.
        var setAsideFrom: String? = nil
        /// Made here and not yet handed to the app.
        var unsent: Bool
        /// Its listing, by folded name → id; nil until fetched.
        var children: [String: UInt64]?
        var listedAt: Date?
    }

    struct Writing {
        var dirty = false
        var modified: Date?
        var created: Date?
    }

    /// One of Archive Utility's scratch folders beside a zip, while it
    /// lasts: what was unpacked into it, what was made beside it meanwhile
    /// (the result's placeholder among them), and whether anything unpacked
    /// was moved out into the drive — which an unzip that failed never does.
    struct ArchiveScratch {
        let parent: UInt64
        let path: String
        var unpacked: Set<String> = []
        var made: Set<UInt64> = []
        var delivered = false
    }

    /// A name this Mac is changing on the server — renaming, moving or
    /// removing what has it, or sending a file to it — or has changed: how
    /// many calls for it are still on their way, and when the last of them
    /// ended (`namesChanged`).
    struct NameChange {
        var underway = 0
        var ended: UInt64 = 0
    }

    /// A folder made here, on its way to the server: its node, where it was
    /// made, the name change it holds until the server and the app's mirror
    /// both have it, and the attempt under way — or the last, which failed.
    struct Make {
        let id: UInt64
        let path: String
        let names: [(folder: UInt64, name: String)]
        var task: Task<Void, Error>
    }

    let bridge: any EngineBridge
    let staging: StagingArea
    let local: LocalStore
    private(set) var volume: BridgeVolume
    private var nodes: [UInt64: Node] = [:]
    private var byPath: [String: UInt64] = [:]
    private var nextID: UInt64 = 16
    private var writing: [UInt64: Writing] = [:]
    private var sendingNow: Set<UInt64> = []
    /// Files made here and closed with nothing in them, not sent yet. Finder
    /// copying a selection of files makes every one of them first, empty,
    /// then — file by file — removes it and makes the file in its place.
    /// Sent, each went up empty, was deleted to the web's trash and went up
    /// again; and a listing that still had a deleted one brought it back,
    /// so making the file there was refused (EEXIST) and the copy stopped.
    /// Held, they cost the server nothing and removing one asks nothing of
    /// it. What nothing comes for — a `touch`, or what a stopped copy left —
    /// goes up once the disk has been quiet for `holdEmptyFor`, or as the
    /// volume goes. Nearly always none.
    private var heldEmpty: Set<UInt64> = []
    private let holdEmptyFor: TimeInterval
    /// When something was last made, written, moved or removed here.
    private var lastChange: Date
    /// The one wait for the disk to go quiet, while anything is held.
    private var sendingHeld: Task<Void, Never>?
    /// Archive Utility's scratch folders, by id; nearly always none.
    private var scratches: [UInt64: ArchiveScratch] = [:]
    /// Paths (folded) whose file a safe save has set aside, and what stands
    /// in for it: the server still has it there, and a listing that shows
    /// it is not believed. Nearly always none.
    private var setAside: [String: UInt64] = [:]
    /// Names this Mac is changing, or changed while a listing of their folder
    /// was on its way, by folder, then by folded name: that listing cannot
    /// say what they are now (ensureListed). Kept only while a listing of the
    /// folder is out, or the change is; nearly always none.
    private var nameChanges: [UInt64: [String: NameChange]] = [:]
    /// Name changes ended so far: a listing asked for when this was n can
    /// know of those up to n, and of none after.
    private var namesChanged: UInt64 = 0
    /// Listings on their way, by folder.
    private var listingsOut: [UInt64: Int] = [:]
    /// Folders made here that the server is still making, by folded path.
    /// Finder is answered at once: a make waited on the server and then on
    /// the app's mirror catching up, 0.6–1 s a folder (`startMaking`).
    /// Whatever goes to the server at, under or above one waits for it first
    /// (`madeFirst`). Nearly always none.
    private var makes: [String: Make] = [:]
    /// Readers by file and version, the most recently used last: a file
    /// open in several places shares one, and its read-ahead.
    private var readers: [(key: String, source: any ByteSource)] = []
    static let readersKept = 32
    private var generation: UInt64
    private var watching: Task<Void, Never>?
    private var changed: (@Sendable (Set<UInt64>, Bool) -> Void)?
    private let now: @Sendable () -> Date

    public init(bridge: any EngineBridge, volume: BridgeVolume, staging: StagingArea, local: LocalStore,
                now: @escaping @Sendable () -> Date = { Date() }, holdEmptyFor: TimeInterval = DriveEngine.emptyFileQuiet) {
        self.bridge = bridge
        self.volume = volume
        self.staging = staging
        self.local = local
        self.generation = volume.generation
        self.now = now
        self.holdEmptyFor = holdEmptyFor
        lastChange = now()
        let root = Node(id: Self.rootID, parent: Self.rootID, name: volume.name, path: "/", isDirectory: true,
                        size: 0, modified: now(), created: now(), fileId: nil, version: "", localOnly: false,
                        unsent: false, children: nil, listedAt: nil)
        nodes[Self.rootID] = root
        byPath[Self.fold("/")] = Self.rootID
    }

    public var readOnly: Bool { volume.readOnly }

    public var statistics: VolumeStatistics {
        VolumeStatistics(totalBytes: UInt64(max(0, volume.totalBytes)), usedBytes: UInt64(max(0, volume.usedBytes)),
                         fileCount: UInt64(max(0, volume.fileCount)))
    }

    // MARK: - Reading the tree

    public func node(_ id: UInt64) throws -> VolumeNode {
        guard let node = nodes[id] else { throw VolumeError.posix(ESTALE) }
        return Self.public(node)
    }

    public func lookup(_ name: String, in directory: UInt64) async throws -> VolumeNode {
        let dir = try folder(directory)
        try await ensureListed(dir.id)
        guard let listing = nodes[dir.id]?.children, let id = listing[Self.fold(name)], let node = nodes[id] else {
            throw VolumeError.posix(ENOENT)
        }
        return Self.public(node)
    }

    public func children(of directory: UInt64) async throws -> [VolumeNode] {
        let dir = try folder(directory)
        try await ensureListed(dir.id)
        let ids = nodes[dir.id]?.children?.values.map { $0 } ?? []
        return ids.compactMap { nodes[$0] }
            .sorted { ($0.isDirectory ? 0 : 1, $0.name.lowercased()) < ($1.isDirectory ? 0 : 1, $1.name.lowercased()) }
            .map(Self.public)
    }

    public func read(_ id: UInt64, at offset: Int64, count: Int) async throws -> Data {
        guard let node = nodes[id] else { throw VolumeError.posix(ESTALE) }
        guard !node.isDirectory else { throw VolumeError.posix(EISDIR) }
        guard offset < Int64(node.size), count > 0 else { return Data() }
        if await staging.contains(id) {
            let data = try await wrap { try await self.staging.read(id, at: offset, count: count) }
            bridge.count(.read, bytes: data.count)
            return data
        }
        // Finder's own files (.DS_Store and the rest) never leave this Mac,
        // and are not the drive's: not counted. A file a safe save set aside
        // is still the drive's, and read from it.
        if node.localOnly, node.setAsideFrom == nil {
            if Self.isRootMarker(node) { return Data() }
            return try await wrap { try await self.local.read(node.path, at: offset, count: count) }
        }
        let source = try await reader(for: node)
        let data = try await wrap { try await source.read(offset: offset, length: count) }
        bridge.count(.read, bytes: data.count)
        return data
    }

    // MARK: - Writing

    /// The node is named as the server will name it (`stored`), which may
    /// not be quite the name asked for: the kernel is told which it is.
    public func create(_ asked: String, in directory: UInt64, isDirectory: Bool) async throws -> VolumeNode {
        lastChange = now()
        let dir = try folder(directory)
        try await ensureListed(dir.id)
        let name = Self.stored(asked)
        guard LocalOnlyPolicy.isValidName(name) else { throw VolumeError.posix(EINVAL) }
        guard nodes[dir.id]?.children?[Self.fold(name)] == nil else { throw VolumeError.posix(EEXIST) }
        let path = Self.join(dir.path, name)
        if name == ".Trashes" {
            // No Trash on this volume: Finder deletes at once instead — into
            // the web's own trash.
            throw VolumeError.posix(EPERM)
        }
        // A safe save's folder for its new copy is this Mac's too: the copy
        // goes up only once it is moved into the drive (promote).
        if dir.localOnly || LocalOnly.isLocalOnly(name) || LocalOnly.isSafeSave(name) {
            try await wrap {
                if isDirectory { try await self.local.createDirectory(path) } else { try await self.local.createFile(path) }
            }
            let node = insert(name: name, parent: dir.id, isDirectory: isDirectory, size: 0,
                              modified: now(), fileId: nil, version: "", localOnly: true, unsent: false)
            noteMade(node, in: dir)
            return Self.public(node)
        }
        guard !readOnly, !dir.readOnly else { throw VolumeError.posix(EACCES) }
        // A new item has no attributes, nor anything in it, whatever an item
        // gone from this path left (deleted on the web, which the store does
        // not hear of).
        if isDirectory {
            // Here at once, and on the server before long (startMaking).
            // Empty, as only this Mac has it: not listed until it is old.
            var node = insert(name: name, parent: dir.id, isDirectory: true, size: 0, modified: now(),
                              fileId: nil, version: "", localOnly: false, unsent: false)
            node.children = [:]
            node.listedAt = now()
            nodes[node.id] = node
            noteMade(node, in: dir)
            startMaking(node.id)
            await local.removeAttributes(under: path)
            return Self.public(node)
        }
        let node = insert(name: name, parent: dir.id, isDirectory: false, size: 0, modified: now(),
                          fileId: nil, version: "", localOnly: false, unsent: true)
        // Made where a safe save set a file aside: it goes up to that path
        // as the file's new contents, and the one set aside is only this Mac's.
        if !setAside.isEmpty { setAside[Self.fold(path)] = nil }
        try await wrap { _ = try await self.staging.create(node.id) }
        // A new file goes up even if nothing is ever written to it — once
        // nothing has come for it for a while (heldEmpty).
        writing[node.id] = Writing(dirty: true)
        noteMade(node, in: dir)
        await local.removeAttributes(under: path)
        return Self.public(node)
    }

    /// Nothing is fetched yet: an app that truncates first (most saves)
    /// never downloads the old bytes.
    public func beginWriting(_ id: UInt64, truncating: Bool) async throws {
        guard let node = nodes[id] else { throw VolumeError.posix(ESTALE) }
        guard !node.isDirectory else { throw VolumeError.posix(EISDIR) }
        if node.localOnly { return }
        guard !readOnly, !node.readOnly else { throw VolumeError.posix(EACCES) }
        if writing[id] == nil { writing[id] = Writing() }
        if truncating { _ = try await setSize(id, to: 0) }
    }

    public func write(_ id: UInt64, at offset: Int64, data: Data) async throws -> Int {
        lastChange = now()
        guard var node = nodes[id] else { throw VolumeError.posix(ESTALE) }
        guard !node.isDirectory else { throw VolumeError.posix(EISDIR) }
        if node.localOnly {
            let n = try await wrap { try await self.local.write(node.path, at: offset, data) }
            node.size = await local.size(node.path)
            node.modified = now()
            nodes[id] = node
            return n
        }
        guard !readOnly, !node.readOnly else { throw VolumeError.posix(EACCES) }
        try await stage(id)
        let n = try await wrap { try await self.staging.write(id, at: offset, data) }
        bridge.count(.write, bytes: n)
        node.size = max(node.size, UInt64(offset) + UInt64(data.count))
        node.modified = now()
        nodes[id] = node
        writing[id, default: Writing()].dirty = true
        return n
    }

    public func setSize(_ id: UInt64, to size: UInt64) async throws -> VolumeNode {
        lastChange = now()
        guard var node = nodes[id] else { throw VolumeError.posix(ESTALE) }
        guard !node.isDirectory else { throw VolumeError.posix(EISDIR) }
        if node.localOnly {
            try await wrap { try await self.local.truncate(node.path, to: size) }
        } else {
            guard !readOnly, !node.readOnly else { throw VolumeError.posix(EACCES) }
            if size == 0 {
                // Emptied: no need for the old bytes at all.
                try await wrap { _ = try await self.staging.create(id) }
            } else {
                try await stage(id)
                try await wrap { try await self.staging.truncate(id, to: size) }
            }
            writing[id, default: Writing()].dirty = true
        }
        node.size = size
        node.modified = now()
        nodes[id] = node
        return Self.public(node)
    }

    /// Finder sets a copy's birth time to its original's: kept, and sent as
    /// the file's own created date — with the bytes when it comes before the
    /// last close, after them when it comes after (as it does from Finder,
    /// which marks the file busy until then: BirthTime.busy, shown here and
    /// never sent).
    public func setCreated(_ id: UInt64, to date: Date) async throws -> VolumeNode {
        guard var node = nodes[id] else { throw VolumeError.posix(ESTALE) }
        let was = node.created
        node.created = date
        nodes[id] = node
        guard !node.localOnly, !node.isDirectory, node.setAsideFrom == nil else { return Self.public(node) }
        let sendable = !BirthTime.isBusy(date)
        if writing[id] != nil {
            // Being written, or on its way (send tells the bridge of a
            // date that came meanwhile).
            writing[id]?.created = sendable ? date : nil
        } else if sendable, date != was, !node.unsent, !readOnly, !node.readOnly {
            // A date is worth less than the copy it came with: not had, it
            // fails nothing.
            try? await bridge.setCreated(node.path, to: date)
        }
        return Self.public(nodes[id] ?? node)
    }

    public func setModified(_ id: UInt64, to date: Date) async throws -> VolumeNode {
        guard var node = nodes[id] else { throw VolumeError.posix(ESTALE) }
        node.modified = date
        nodes[id] = node
        if node.localOnly {
            await local.setModified(node.path, to: date)
        } else if writing[id] != nil {
            // Sent with the bytes, so the upload keeps the date the copy had.
            writing[id]?.modified = date
        }
        return Self.public(node)
    }

    /// The last close: what was written goes to the app. On failure it stays
    /// staged and pending, and is tried again at the next sync. A file made
    /// here and closed empty waits instead (heldEmpty).
    public func finishWriting(_ id: UInt64) async throws {
        try await send(id, holdingEmpty: true)
    }

    private func send(_ id: UInt64, holdingEmpty: Bool) async throws {
        // One send at a time: a sync while a promoted file is on its way
        // does not send it twice.
        guard !sendingNow.contains(id) else { return }
        sendingNow.insert(id)
        defer { sendingNow.remove(id) }
        // Into a folder made here: once the server has it.
        if !makes.isEmpty, let node = nodes[id] { try await madeFirst([node.path]) }
        guard let state = writing[id] else { return }
        guard state.dirty, let node = nodes[id], !node.localOnly else {
            if !(state.dirty) { writing[id] = nil; await staging.remove(id) }
            return
        }
        // Most likely one of Finder's: it is removed, or written into, before
        // long. Until then it is this Mac's.
        if holdingEmpty, node.unsent, node.size == 0 {
            hold(id)
            return
        }
        heldEmpty.remove(id)
        guard let url = await staging.url(id) else { writing[id] = nil; return }
        // Sent to where it is now (removed meanwhile, it is not sent). Its
        // name is changing on the server until the app has answered, which a
        // listing meanwhile cannot know of.
        guard let sending = nodes[id] else { return }
        let sent = (folder: sending.parent, name: sending.name, path: sending.path)
        var changes = changing([(sent.folder, sent.name)])
        defer { doneChanging(changes) }
        let entry = try await wrap {
            try await self.bridge.putFile(sent.path, from: url, modified: state.modified, created: state.created)
        }
        // Where it went on the server, should a folder it is in have moved
        // meanwhile (the app moves what is on its way with the folder).
        var landed = Self.join(nodes[sent.folder]?.path ?? (sent.path as NSString).deletingLastPathComponent, sent.name)
        // Not on the server before, it was renamed or moved here alone while
        // on its way (rename): it follows now, over whatever the rename took
        // the place of — whose new contents it becomes, as it would have had
        // it been sent there (DriveWriter); the rename left that file on the
        // server. Moved again meanwhile, it follows again: until it has
        // caught up it is still unsent, and moves only here.
        //
        // A birth time set while it was on its way — Finder sets the copy's
        // just after the last close — follows too, to where it is then.
        var told = state.created
        while true {
            if sending.unsent, let moved = nodes[id], moved.path != landed {
                changes += changing([(moved.parent, moved.name)])
                _ = try await wrap { try await self.bridge.rename(landed, to: moved.path, replace: true) }
                landed = moved.path
            } else if let created = writing[id]?.created, created != told {
                told = created
                try? await bridge.setCreated(landed, to: created)
            } else {
                break
            }
        }
        // The tree has it as it is now, and only what the server said is
        // taken from the answer: written back whole, the node went back to
        // where it was sent from while the tree had it where it went.
        guard var current = nodes[id] else {
            // Removed: what was sent goes too (the app stops its upload).
            writing[id] = nil
            await staging.remove(id)
            _ = try? await wrap { try await self.bridge.delete(landed) }
            return
        }
        current.fileId = entry.id
        current.version = entry.version
        current.size = UInt64(max(0, entry.size))
        current.unsent = false
        nodes[id] = current
        writing[id] = nil
        await staging.remove(id)
    }

    /// An empty file made here waits, with one wait for the disk to go quiet
    /// however many are held.
    private func hold(_ id: UInt64) {
        heldEmpty.insert(id)
        guard sendingHeld == nil else { return }
        sendingHeld = Task { [weak self] in await self?.sendHeldOnceQuiet() }
    }

    /// Sleeps out the quiet the disk still owes, then sends what is held and
    /// still empty: nothing came for it. A change meanwhile — the copy going
    /// on — starts the wait again; what was written meanwhile is sent as it
    /// closes, as any file is.
    private func sendHeldOnceQuiet() async {
        while !heldEmpty.isEmpty, !Task.isCancelled {
            let owed = holdEmptyFor - now().timeIntervalSince(lastChange)
            if owed > 0 {
                try? await Task.sleep(nanoseconds: UInt64(owed * 1_000_000_000))
                continue
            }
            for id in heldEmpty.sorted() {
                heldEmpty.remove(id)
                guard let node = nodes[id], node.unsent, node.size == 0 else { continue }
                try? await send(id, holdingEmpty: false)
            }
        }
        sendingHeld = nil
    }

    /// Named as the server will name it, as `create` is.
    public func rename(_ id: UInt64, from directory: UInt64, name: String,
                       to newDirectory: UInt64, newName asked: String, replacing: UInt64?) async throws -> VolumeNode {
        lastChange = now()
        // An empty file made here (heldEmpty), moved over a file the server
        // has: an app saving an emptied document. Sent first, as it was at its
        // close before empty files waited, it becomes that file's new contents
        // (DriveWriter) — not a file of its own, with the document in the trash.
        if !heldEmpty.isEmpty, heldEmpty.contains(id), let replacing, replacing != id, let over = nodes[replacing],
           !over.unsent, !over.localOnly, !over.isDirectory {
            try await send(id, holdingEmpty: false)
        }
        // A folder made here, or anything in one or going into one, moves
        // once the server has it — and what is being made inside a folder
        // moving, or one moved over, before it moves. Nothing else being made
        // in the folder it goes to is waited for: a rename at the top of a
        // drive during a big copy goes at once.
        if !makes.isEmpty, let node = nodes[id], let to = nodes[newDirectory] {
            try await madeFirst([node.path, Self.join(to.path, Self.stored(asked))])
            if !makes.isEmpty, let to = nodes[newDirectory] { try await madeFirst([to.path], under: false) }
        }
        guard let node = nodes[id] else { throw VolumeError.posix(ESTALE) }
        let from = try folder(directory), to = try folder(newDirectory)
        try await ensureListed(to.id)
        let newName = Self.stored(asked)
        guard LocalOnlyPolicy.isValidName(newName) else { throw VolumeError.posix(EINVAL) }
        let newPath = Self.join(to.path, newName)
        if to.path.hasPrefix("/.Trashes") || newName == ".Trashes" { throw VolumeError.posix(EPERM) }
        let over = to.children?[Self.fold(newName)].flatMap { nodes[$0] }
        if let over, over.id != id, replacing == nil { throw VolumeError.posix(EEXIST) }
        if !scratches.isEmpty { noteMoved(node, to: to, newName: newName) }
        // The names this changes on the server say nothing in a listing of
        // their folder until it has answered, nor in one asked for before
        // (ensureListed).
        let changes = changing(serverNames(of: node) + [(to.id, newName)])
        defer { doneChanging(changes) }

        // A sandboxed app's safe save setting the document aside, and the
        // document set aside put back, or moved on.
        if !node.localOnly, !node.isDirectory, !to.localOnly, LocalOnly.isSafeSave(newName) {
            return try await setAside(id, from: from, to: to, newName: newName, over: over)
        }
        if node.setAsideFrom != nil, !to.localOnly, !LocalOnly.isLocalOnly(newName), !LocalOnly.isSafeSave(newName) {
            return try await putBack(id, from: from, to: to, newName: newName, over: over)
        }
        // What macOS made for itself, renamed into the drive under a name of
        // its own: Archive Utility's unpacked files, an app's safe save.
        if node.localOnly, !to.localOnly, !LocalOnly.isLocalOnly(newName), !LocalOnly.isSafeSave(newName) {
            return try await promote(id, from: from, to: to, newName: newName, over: over)
        }
        if let over, over.id != id {
            // As rename(2): a folder replaces only a folder, and only an empty
            // one. The kernel leaves that to the file system, and the server's
            // replace takes what is there whole: a folder moved over another
            // took everything the other held.
            if node.isDirectory != over.isDirectory { throw VolumeError.posix(node.isDirectory ? ENOTDIR : EISDIR) }
            if over.isDirectory {
                try await ensureListed(over.id)
                guard nodes[id] != nil, let target = nodes[over.id] else { throw VolumeError.posix(ESTALE) }
                guard (target.children ?? [:]).isEmpty else { throw VolumeError.posix(ENOTEMPTY) }
            }
        }
        let oldPath = node.path
        if node.localOnly || to.localOnly || LocalOnly.isLocalOnly(newName) {
            // macOS's own files move among themselves; a real file cannot
            // become one (it would vanish from the web).
            guard node.localOnly else { throw VolumeError.posix(EPERM) }
            // The tree first, then the store: anything that runs while the
            // store is asked (the engine is an actor) finds the item where it
            // went — a folder it was in being removed meanwhile takes nothing
            // with it.
            if let over, over.id != id { drop(over.id) }
            move(id, from: from.id, to: to.id, newName: newName)
            await self.local.move(oldPath, to: newPath)
        } else {
            // Out of a locked folder, into one, or a locked item itself: the
            // app would move the real file the locked one stands for.
            guard !readOnly, !node.readOnly, !from.readOnly, !to.readOnly else { throw VolumeError.posix(EACCES) }
            // Into the place of a file a safe save set aside, which the
            // server still has there: it replaces that file.
            let setAsideThere = !setAside.isEmpty && setAside[Self.fold(newPath)] != nil
            if node.unsent {
                // Not on the server yet: it goes up under the new name. On its
                // way there now, it follows once it has arrived, as the new
                // contents of the file it replaces (finishWriting): deleted
                // here, the document an app saved over would go to the trash.
                if let over, over.id != id, !sendingNow.contains(id) || over.unsent { try await removeFromServer(over) }
            } else {
                let replace = (over != nil && over?.id != id) || setAsideThere
                _ = try await wrap { try await self.bridge.rename(oldPath, to: newPath, replace: replace) }
            }
            if setAsideThere { setAside[Self.fold(newPath)] = nil }
            if let over, over.id != id { drop(over.id) }
            move(id, from: from.id, to: to.id, newName: newName)
            await self.local.move(oldPath, to: newPath)
        }
        // Removed meanwhile, by another call while this one waited: said so,
        // rather than taking the whole file system down.
        guard let moved = nodes[id] else { throw VolumeError.posix(ESTALE) }
        return Self.public(moved)
    }

    /// A file or folder of macOS's own making (in .TemporaryItems, say)
    /// renamed into the drive under a name of its own becomes the drive's:
    /// what Archive Utility unpacks, and what an app saving safely writes
    /// beside the original before swapping it in. Kept here, it would stay
    /// on this Mac and never reach the web.
    ///
    /// Its folders are made on the server, and its files staged, before
    /// anything here moves: should either fail, the item stays where it was.
    /// Then it and what it holds take their places in the drive, and its
    /// files go up after the rename has answered — pending until sent, as a
    /// copy's are, and sent at the next sync should that fail. macOS's own
    /// files inside it (.DS_Store, ._*) stay this Mac's.
    private func promote(_ id: UInt64, from: Node, to: Node, newName: String, over: Node?) async throws -> VolumeNode {
        guard let node = nodes[id] else { throw VolumeError.posix(ESTALE) }
        guard !readOnly, !to.readOnly else { throw VolumeError.posix(EACCES) }
        if let over, over.id != id {
            // A folder is never put over another (its contents would mix),
            // nor a file over a folder or the other way round.
            if over.isDirectory || node.isDirectory { throw VolumeError.posix(over.isDirectory ? (node.isDirectory ? ENOTEMPTY : EISDIR) : ENOTDIR) }
            guard !over.readOnly else { throw VolumeError.posix(EACCES) }
        }
        let oldPath = node.path, newPath = Self.join(to.path, newName)
        let path = { (relative: String) in relative.isEmpty ? newPath : Self.join(newPath, relative) }
        let items = await promotable(oldPath)
        for item in items where item.directory {
            _ = try await wrap { try await self.bridge.mkdir(path(item.relative)) }
        }
        // Waited on the server: still here, still where it was, its folder
        // still there, and still holding what it held?
        guard let current = nodes[id], current.path == oldPath, nodes[to.id] != nil,
              await promotable(oldPath).map(\.relative) == items.map(\.relative) else { throw VolumeError.posix(ESTALE) }

        // Each item's id — the one the kernel knows it by, where it has one —
        // and its files staged, all before anything moves.
        var planned: [(relative: String, directory: Bool, modified: Date, created: Date, id: UInt64)] = []
        for item in items {
            let known = item.relative.isEmpty ? id : byPath[Self.fold(Self.join(oldPath, item.relative))]
            let pid = known ?? { defer { nextID += 1 }; return nextID }()
            planned.append((item.relative, item.directory, item.modified, nodes[pid]?.created ?? item.modified, pid))
        }
        var staged: [UInt64] = []
        do {
            for item in planned where !item.directory {
                let source = Self.join(oldPath, item.relative.isEmpty ? "" : item.relative)
                guard let url = await local.fileURL(item.relative.isEmpty ? oldPath : source) else { throw VolumeError.posix(ESTALE) }
                try await wrap { try await self.staging.adopt(item.id, from: url) }
                staged.append(item.id)
            }
        } catch {
            for file in staged { await staging.remove(file) }
            throw error
        }

        // Saved over, or a node a listing made for the new path meanwhile:
        // the new bytes go up to its path, as a new version of the file
        // there, and the old node goes.
        if let other = byPath[Self.fold(newPath)], other != id, let replaced = nodes[other] {
            if replaced.unsent { writing[replaced.id] = nil; await staging.remove(replaced.id) }
            drop(replaced.id)
        }
        move(id, from: from.id, to: to.id, newName: newName)
        // Into the place of the document a safe save set aside (setAside):
        // the same, a new version of the file the server has there.
        if !setAside.isEmpty { setAside[Self.fold(newPath)] = nil }
        await local.move(oldPath, to: newPath)

        var sending: [UInt64] = []
        for item in planned {
            let at = path(item.relative)
            let parentPath = item.relative.isEmpty ? to.path : (at as NSString).deletingLastPathComponent
            guard let parent = item.relative.isEmpty ? to.id : byPath[Self.fold(parentPath)] else { continue }
            byPath[Self.fold(at)] = item.id
            let size = item.directory ? 0 : await local.size(at)
            var made = insert(name: (at as NSString).lastPathComponent, parent: parent, isDirectory: item.directory, size: size,
                              modified: item.modified, fileId: nil, version: "", localOnly: false, unsent: !item.directory)
            made.created = item.created
            if item.directory {
                // Its listing is what was made in it, until the server's is asked for.
                made.children = made.children ?? [:]
                made.listedAt = now()
            } else {
                writing[made.id] = Writing(dirty: true, modified: item.modified,
                                           created: BirthTime.isBusy(item.created) ? nil : item.created)
                sending.append(made.id)
            }
            nodes[made.id] = made
        }
        await local.release(planned.map { path($0.relative) })
        // Sent after the rename has answered: a big unpacked folder does not
        // hold up the app that moved it. Not sent (offline, say): pending,
        // for the next sync.
        if !sending.isEmpty {
            Task { for file in sending { try? await self.finishWriting(file) } }
        }
        guard let moved = nodes[id] else { throw VolumeError.posix(ESTALE) }
        return Self.public(moved)
    }

    /// What of a local item and its contents can be the drive's: all of it
    /// but macOS's own files inside it.
    private func promotable(_ path: String) async -> [(relative: String, directory: Bool, modified: Date)] {
        await local.subtree(path).filter { !LocalOnly.isLocalOnly(path: $0.relative) }
    }

    /// A safe save setting the document aside. A sandboxed app's NSDocument
    /// (TextEdit, Preview, Pages) on a volume with no item replacement
    /// folder — a drive's disk has none, as it is not MNT_LOCAL — and no
    /// atomic swap (FSKit refuses RENAME_SWAP) writes the new copy into a
    /// "<name>.sb-…" folder beside the document, renames the document to
    /// another "<name>.sb-…", moves the copy into its place and removes the
    /// one set aside. Done on the server, every such save failed (0.5.27):
    /// a listing the change feed set off while the rename was on its way
    /// came back with it, older than it, put the document's name back and
    /// lost what was set aside — so the copy could not be moved in (EEXIST)
    /// nor the document put back (ESTALE), and the document was left under
    /// the "….sb-…" name. Had it worked, each save would have made a new
    /// file and sent the document to the trash.
    ///
    /// Here the server never sees it go. What is set aside stands in for the
    /// document on this Mac — hidden, read from the server, never sent —
    /// and the server's file there is not listed meanwhile. The copy moved
    /// into its place goes up to its path as its new contents: the same
    /// file, a new version (promote). Put back instead, nothing changes
    /// (putBack); removed with nothing in its place, the document goes.
    private func setAside(_ id: UInt64, from: Node, to: Node, newName: String, over: Node?) async throws -> VolumeNode {
        guard let node = nodes[id] else { throw VolumeError.posix(ESTALE) }
        guard !readOnly, !node.readOnly, !from.readOnly, !to.readOnly else { throw VolumeError.posix(EACCES) }
        // Its bytes must be the server's: with changes of its own still on
        // their way there, it is not set aside, and the save fails whole.
        guard !node.unsent, node.fileId != nil, writing[id]?.dirty != true, !sendingNow.contains(id) else {
            throw VolumeError.posix(EBUSY)
        }
        if let over, over.id != id {
            // Under a safe save's name, only one of its own can be there.
            guard over.localOnly, over.setAsideFrom == nil, !over.isDirectory else { throw VolumeError.posix(EEXIST) }
            drop(over.id)
            await local.remove(over.path)
        }
        let oldPath = node.path
        writing[id] = nil
        move(id, from: from.id, to: to.id, newName: newName)
        nodes[id]?.localOnly = true
        nodes[id]?.setAsideFrom = oldPath
        setAside[Self.fold(oldPath)] = id
        await local.move(oldPath, to: Self.join(to.path, newName))
        guard let moved = nodes[id] else { throw VolumeError.posix(ESTALE) }
        return Self.public(moved)
    }

    /// The document a safe save set aside, put back where it was — the save
    /// failed, and NSFileManager undoes its first move — with nothing asked
    /// of the server, which never saw it go; or moved on under a name of its
    /// own, which is the server's rename of the document.
    private func putBack(_ id: UInt64, from: Node, to: Node, newName: String, over: Node?) async throws -> VolumeNode {
        guard let node = nodes[id], let original = node.setAsideFrom else { throw VolumeError.posix(ESTALE) }
        guard !readOnly, !node.readOnly, !to.readOnly else { throw VolumeError.posix(EACCES) }
        // Something took its place meanwhile (the save's copy): its old
        // contents are not put back over that.
        guard setAside[Self.fold(original)] == id else { throw VolumeError.posix(EPERM) }
        let oldPath = node.path, newPath = Self.join(to.path, newName)
        if Self.fold(newPath) != Self.fold(original) {
            if let over, over.id != id {
                if over.isDirectory { throw VolumeError.posix(EISDIR) }
                guard !over.readOnly else { throw VolumeError.posix(EACCES) }
            }
            _ = try await wrap { try await self.bridge.rename(original, to: newPath, replace: over != nil && over?.id != id) }
            if let over, over.id != id { drop(over.id) }
        }
        setAside[Self.fold(original)] = nil
        move(id, from: from.id, to: to.id, newName: newName)
        nodes[id]?.localOnly = false
        nodes[id]?.setAsideFrom = nil
        await local.move(oldPath, to: newPath)
        guard let moved = nodes[id] else { throw VolumeError.posix(ESTALE) }
        return Self.public(moved)
    }

    public func remove(_ id: UInt64, name: String, from directory: UInt64) async throws {
        lastChange = now()
        if !makes.isEmpty, let node = nodes[id] { try await madeFirst([node.path]) }
        guard var node = nodes[id] else { throw VolumeError.posix(ESTALE) }
        if node.isDirectory {
            // rmdir takes an empty folder only. The kernel leaves that to the
            // file system, and the server's delete takes a folder whole: a
            // tool removing a folder only if it is empty took it all.
            try await ensureListed(id)
            guard let listed = nodes[id] else { throw VolumeError.posix(ESTALE) }
            guard (listed.children ?? [:]).isEmpty else { throw VolumeError.posix(ENOTEMPTY) }
            node = listed
        }
        // As for a rename: gone from the server, the name is not brought back
        // by a listing on its way meanwhile (ensureListed).
        let changes = changing(serverNames(of: node))
        defer { doneChanging(changes) }
        if node.localOnly {
            if let original = node.setAsideFrom, setAside[Self.fold(original)] == id {
                // Set aside, and removed with nothing moved into its place:
                // the document is removed, as it would be on any disk.
                guard !readOnly, !node.readOnly else { throw VolumeError.posix(EACCES) }
                try await wrap { try await self.bridge.delete(original) }
                setAside[Self.fold(original)] = nil
            }
            await local.remove(node.path)
        } else {
            guard !readOnly, !node.readOnly else { throw VolumeError.posix(EACCES) }
            try await removeFromServer(node)
            await local.removeAttributes(under: node.path)
        }
        drop(id)
        if !scratches.isEmpty, let scratch = scratches.removeValue(forKey: id), !scratch.delivered {
            // Answered first: Archive Utility does not wait on the app.
            Task { await self.failedUnzip(scratch) }
        }
    }

    // MARK: - Archive Utility on a drive

    /// Where Archive Utility unpacks a zip on a drive: a folder of this name
    /// beside it (LocalOnly keeps it on this Mac).
    static let scratchPrefix = ".ArchiveServiceTemp"
    static let quarantine = "com.apple.quarantine"

    /// Archive Utility at work beside a zip: its scratch folder made, what it
    /// unpacks into it, and what it makes beside it for the result.
    private func noteMade(_ node: Node, in dir: Node) {
        if node.isDirectory, node.name.hasPrefix(Self.scratchPrefix), !dir.localOnly {
            scratches[node.id] = ArchiveScratch(parent: dir.id, path: node.path)
            return
        }
        guard !scratches.isEmpty else { return }
        if scratches[dir.id] != nil {
            scratches[dir.id]?.unpacked.insert(node.name)
        } else if !node.localOnly {
            for (id, scratch) in scratches where scratch.parent == dir.id { scratches[id]?.made.insert(node.id) }
        }
    }

    /// Something unpacked moved out into the drive: that unzip worked. A
    /// name moved into a scratch folder was unpacked.
    private func noteMoved(_ node: Node, to: Node, newName: String) {
        let from = Self.fold(node.path)
        for (id, scratch) in scratches {
            if to.id == id { scratches[id]?.unpacked.insert(newName) }
            if from.hasPrefix(Self.fold(scratch.path) + "/"), !to.localOnly, !LocalOnly.isLocalOnly(newName) {
                scratches[id]?.delivered = true
            }
        }
    }

    /// Archive Utility threw away what it unpacked beside a zip and moved
    /// none of it out: an unzip that failed. When a zip there came from the
    /// internet — which Archive Utility cannot unzip on a drive — the app is
    /// told, and unzips it itself. Archive Utility's placeholder for the
    /// result is named, not removed: Archive Utility removes it itself once
    /// its error is closed, and the app does after that if it is still there.
    private func failedUnzip(_ scratch: ArchiveScratch) async {
        guard let folder = nodes[scratch.parent] else { return }
        let unpacked = scratch.unpacked.filter { !LocalOnly.isLocalOnly($0) && $0 != "__MACOSX" }.sorted()
        guard !unpacked.isEmpty else { return }
        var zips: [String] = []
        for id in folder.children?.values.map({ $0 }) ?? [] {
            guard let node = nodes[id], !node.isDirectory, node.name.lowercased().hasSuffix(".zip"),
                  (try? await local.attribute(Self.quarantine, of: node.path)) != nil else { continue }
            zips.append(node.name)
        }
        guard !zips.isEmpty else { return }
        // Named as the result would land: the zip's one item, or a folder
        // named after the zip — with " 2" or the like for a name taken.
        let results = Set((unpacked + zips.map { ($0 as NSString).deletingPathExtension }).map(Self.fold))
        let placeholders = scratch.made.compactMap { id -> String? in
            guard let node = nodes[id], node.parent == scratch.parent, !node.localOnly,
                  node.isDirectory ? (node.children ?? [:]).isEmpty : node.size == 0,
                  results.contains(Self.fold(node.name))
                    || results.contains(Self.fold(Self.unnumbered(node.name, isDirectory: node.isDirectory))) else { return nil }
            return node.name
        }
        await bridge.unzipFailed(UnzipFailure(folder: folder.path, zips: Array(zips.sorted().prefix(UnzipFailure.maxNames)),
                                              unpacked: Array(unpacked.prefix(UnzipFailure.maxNames)),
                                              unpackedCount: unpacked.count, placeholders: placeholders.sorted()))
    }

    /// A name as Archive Utility numbers one it finds taken, without its
    /// number: "Footage" for "Footage 2", "notes.txt" for "notes 2.txt".
    static func unnumbered(_ name: String, isDirectory: Bool) -> String {
        let ext = isDirectory ? "" : (name as NSString).pathExtension
        let stem = ext.isEmpty ? name : (name as NSString).deletingPathExtension
        guard let space = stem.lastIndex(of: " "), space > stem.startIndex else { return name }
        let number = stem[stem.index(after: space)...]
        guard !number.isEmpty, number.allSatisfy({ $0.isASCII && $0.isNumber }) else { return name }
        let base = String(stem[..<space])
        return ext.isEmpty ? base : "\(base).\(ext)"
    }

    /// Everything written goes to the app now: a sync. Empty files made here
    /// go too only with `everything`, as the volume goes — a sync comes in
    /// the middle of a copy too, and they wait for it (heldEmpty).
    public func synchronize(everything: Bool = false) async throws {
        var failure: Error?
        // Folders made here first — what is sent may be going into one — and
        // one whose make failed is tried again.
        if !makes.isEmpty {
            do { try await madeFirst(["/"]) } catch { failure = error }
        }
        for id in writing.keys where writing[id]?.dirty == true {
            do { try await send(id, holdingEmpty: !everything) } catch { failure = error }
        }
        if let failure { throw failure }
    }

    public func forget(_ id: UInt64) {
        // Kept: the id stays the path's for the whole mount.
    }

    // MARK: - Extended attributes

    public func xattr(named name: String, of id: UInt64) async throws -> Data {
        guard let node = nodes[id] else { throw VolumeError.posix(ESTALE) }
        return try await wrap { try await self.local.attribute(name, of: node.path) }
    }

    public func setXattr(named name: String, of id: UInt64, to value: Data?, createOnly: Bool, replaceOnly: Bool) async throws {
        guard let node = nodes[id] else { throw VolumeError.posix(ESTALE) }
        try await wrap { try await self.local.setAttribute(name, of: node.path, to: value, createOnly: createOnly, replaceOnly: replaceOnly) }
    }

    public func xattrNames(of id: UInt64) async throws -> [String] {
        guard let node = nodes[id] else { throw VolumeError.posix(ESTALE) }
        return await local.attributeNames(of: node.path)
    }

    // MARK: - Changes from elsewhere

    public func observeChanges(_ handler: @escaping @Sendable (Set<UInt64>, Bool) -> Void) {
        changed = handler
        guard watching == nil else { return }
        watching = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                let since = await self.generation
                do {
                    let news = try await self.bridge.changes(since: since)
                    await self.apply(news)
                } catch BridgeFailure.disconnected {
                    // A dropped connection reads the same as the app gone
                    // (FSBridgeClient.bridgeError) — a long-poll across sleep,
                    // or the listener at its limit. Only a session that no
                    // longer answers ends the watch: left stopped, web changes
                    // never reached this disk again until it was remounted.
                    guard await self.sessionAnswers() else { return }
                    // A listener turning new connections away answers a probe
                    // on a kept one: asked again at once, it would be asked in
                    // a loop.
                    try? await Task.sleep(nanoseconds: 1_000_000_000)
                } catch {
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                }
            }
        }
    }

    /// Whether the app still knows this volume's session: asked up to three
    /// times a second apart, so one more dropped connection is not taken for
    /// the end. False once it refuses the session, or cannot be reached.
    private func sessionAnswers() async -> Bool {
        for attempt in 0..<3 {
            if attempt > 0 { try? await Task.sleep(nanoseconds: 1_000_000_000) }
            if Task.isCancelled { return false }
            do {
                volume = try await bridge.volume()
                return true
            } catch BridgeFailure.disconnected {
                continue
            } catch {
                return true // slow or odd, but there: the watch goes on
            }
        }
        return false
    }

    public func shutdown() {
        watching?.cancel()
        watching = nil
        sendingHeld?.cancel()
        sendingHeld = nil
    }

    /// Folders that changed are listed afresh; what they held that changed
    /// or went is reported, so the kernel drops its copies.
    func apply(_ news: BridgeChanges) async {
        generation = max(generation, news.generation)
        var touched: Set<UInt64> = []
        let folders: [UInt64] = news.all
            ? nodes.values.filter { $0.isDirectory && $0.children != nil }.map(\.id)
            : news.paths.compactMap { byPath[Self.fold($0)] }
        for id in folders {
            let before = nodes[id]?.children?.values.map { ($0, nodes[$0]?.version ?? "") } ?? []
            nodes[id]?.listedAt = nil
            try? await ensureListed(id)
            let after = Set(nodes[id]?.children?.values.map { $0 } ?? [])
            for (child, version) in before where !after.contains(child) || nodes[child]?.version != version {
                touched.insert(child)
            }
            touched.insert(id)
        }
        if let volume = try? await bridge.volume() { self.volume = volume }
        if !touched.isEmpty || news.all { changed?(touched, news.all) }
    }

    // MARK: - The tree, kept

    private func folder(_ id: UInt64) throws -> Node {
        guard let node = nodes[id] else { throw VolumeError.posix(ESTALE) }
        guard node.isDirectory else { throw VolumeError.posix(ENOTDIR) }
        return node
    }

    /// The folder's listing, from the bridge when it is older than the TTL
    /// (or was dropped by a change), merged with what lives only here.
    private func ensureListed(_ id: UInt64) async throws {
        guard let dir = nodes[id] else { throw VolumeError.posix(ESTALE) }
        if let at = dir.listedAt, now().timeIntervalSince(at) < Self.listingTTL, dir.children != nil { return }
        // The engine is an actor, and other calls run while this one waits
        // for the bridge: anything in the folder by the time the listing
        // arrives that was not in it when the listing was asked for was made
        // meanwhile — a file Finder has begun to copy, a folder it has just
        // made — and a listing older than it cannot say it is gone. Nor can
        // it say what a name is that this Mac has renamed, moved, removed or
        // sent to since, or is changing now (`nameChanges`): such a name is as
        // this Mac has it, and the rest of the listing is taken as it came.
        // Merged whole, a listing from before a rename that took a second on
        // the server brought the old name back and lost the renamed item —
        // every TextEdit save failed so on 0.5.27.
        let before = Set(dir.children?.values ?? [:].values)
        let asked = namesChanged
        listingsOut[id, default: 0] += 1
        defer { listingBack(id) }
        var entries: [BridgeEntry] = []
        // The folder as it is now, but for what changed here meanwhile.
        var current = true
        if !dir.localOnly {
            do {
                entries = try await bridge.list(dir.path)
            } catch BridgeFailure.notFound {
                // Moved by this Mac meanwhile, or being moved now: somewhere
                // else, not empty. What was listed stands, and it is listed
                // again at the next look; never listed, it is asked for where
                // it is now.
                if movedHere(id, from: dir.path) {
                    if nodes[id]?.children != nil { return }
                    if let moved = nodes[id], moved.path != dir.path { return try await ensureListed(id) }
                    current = false
                }
            } catch let failure as BridgeFailure {
                // Offline or refused: what was listed before still stands.
                if dir.children != nil { return }
                throw VolumeError.posix(failure.errno)
            }
        }
        // What only this Mac has in it (macOS's own files), with what the
        // tree does not hold yet looked up now: after this nothing is waited
        // for, so the folder as it is now is what is merged.
        let localPath = nodes[id]?.path ?? dir.path
        var unknown: [(name: String, isDirectory: Bool, size: UInt64, modified: Date)] = []
        for name in await local.names(in: localPath) where nodes[id]?.children?[Self.fold(name)] == nil {
            let at = Self.join(localPath, name)
            unknown.append((name, await local.isDirectory(at), await local.size(at), await local.modified(at)))
        }
        // Removed meanwhile: nothing to merge it with.
        guard let path = nodes[id]?.path else { return }
        // Nearly always nothing changed here meanwhile, and nothing is asked.
        let changedHere = nameChanges[id] != nil
        var listing: [String: UInt64] = [:]
        for entry in entries where !LocalOnly.isLocalOnly(entry.name) {
            let key = Self.fold(entry.name)
            // Set aside by a safe save: listed where it was set aside, not
            // where the server still has it.
            if !setAside.isEmpty, setAside[Self.fold(Self.join(path, entry.name))] != nil { continue }
            if changedHere, !canSay(key, in: id, asked: asked) { continue }
            listing[key] = upsert(entry, parent: id)
        }
        // Files made here, not yet on the server, stay listed, and so does
        // whatever was made, or had its name changed, while the listing was
        // on its way.
        for child in nodes[id]?.children?.values ?? [:].values {
            guard let node = nodes[child], node.unsent || node.localOnly || !before.contains(child)
                    || (changedHere && !canSay(Self.fold(node.name), in: id, asked: asked)) else { continue }
            listing[Self.fold(node.name)] = child
        }
        for item in unknown where listing[Self.fold(item.name)] == nil {
            listing[Self.fold(item.name)] = insert(name: item.name, parent: id, isDirectory: item.isDirectory, size: item.size,
                                                   modified: item.modified, fileId: nil, version: "", localOnly: true,
                                                   unsent: false).id
        }
        if id == Self.rootID {
            // Dated as the disk is: 1970 reads as the last day of 1969 in Finder.
            let mounted = nodes[Self.rootID]?.created ?? now()
            for marker in LocalOnly.rootMarkers where listing[Self.fold(marker)] == nil {
                listing[Self.fold(marker)] = insert(name: marker, parent: id, isDirectory: false, size: 0, modified: mounted,
                                                    fileId: nil, version: "", localOnly: true, unsent: false).id
            }
        }
        // Gone from the listing: forgotten, with anything under it — if the
        // listing could have known of it. What was made after it was asked
        // for stays.
        let listed = Set(listing.values)
        for (_, child) in nodes[id]?.children ?? [:] where !listed.contains(child) {
            if before.contains(child) {
                drop(child, fromParent: false)
            } else if let node = nodes[child] {
                listing[Self.fold(node.name)] = child
            }
        }
        nodes[id]?.children = listing
        if current { nodes[id]?.listedAt = now() }
    }

    /// The names a change to the node changes on the server, each a folder
    /// and a name in it: its own — and, for a document a safe save set
    /// aside, the one the server still has it under.
    private func serverNames(of node: Node) -> [(folder: UInt64, name: String)] {
        var names = [(folder: node.parent, name: node.name)]
        if let original = node.setAsideFrom,
           let folder = byPath[Self.fold((original as NSString).deletingLastPathComponent)] {
            names.append((folder, (original as NSString).lastPathComponent))
        }
        return names
    }

    /// Names about to change on the server: until `doneChanging`, and after
    /// it for a listing asked for before, a listing of their folder does not
    /// say what they are. Returns them as `nameChanges` keeps them.
    private func changing(_ names: [(folder: UInt64, name: String)]) -> [(folder: UInt64, name: String)] {
        let keys = names.map { (folder: $0.folder, name: Self.fold($0.name)) }
        for key in keys { nameChanges[key.folder, default: [:]][key.name, default: NameChange()].underway += 1 }
        return keys
    }

    /// The change to these names has ended, made or refused: a listing asked
    /// for from now on says what they are. Kept for one already on its way.
    private func doneChanging(_ keys: [(folder: UInt64, name: String)]) {
        namesChanged += 1
        for key in keys {
            guard var change = nameChanges[key.folder]?[key.name] else { continue }
            change.underway -= 1
            change.ended = namesChanged
            if change.underway > 0 || listingsOut[key.folder] != nil {
                nameChanges[key.folder]?[key.name] = change
            } else {
                nameChanges[key.folder]?[key.name] = nil
                if nameChanges[key.folder]?.isEmpty == true { nameChanges[key.folder] = nil }
            }
        }
    }

    /// Whether a listing of the folder asked for when `namesChanged` was
    /// `asked` can say what `key` is: not while this Mac is changing it, nor
    /// once it has, after.
    private func canSay(_ key: String, in folder: UInt64, asked: UInt64) -> Bool {
        guard let change = nameChanges[folder]?[key] else { return true }
        return change.underway == 0 && change.ended <= asked
    }

    /// A listing of the folder came back, or failed. Once none is out, what
    /// changed in it meanwhile is forgotten — but for what is changing still.
    private func listingBack(_ folder: UInt64) {
        guard let out = listingsOut[folder] else { return }
        if out > 1 { listingsOut[folder] = out - 1; return }
        listingsOut[folder] = nil
        guard let changes = nameChanges[folder] else { return }
        let underway = changes.filter { $0.value.underway > 0 }
        nameChanges[folder] = underway.isEmpty ? nil : underway
    }

    /// Whether this Mac has moved the folder, or one it is in, since it was
    /// at `path`, or is moving or removing it now: nothing found at `path`
    /// then means it is somewhere else, not that it is empty.
    private func movedHere(_ id: UInt64, from path: String) -> Bool {
        guard var node = nodes[id] else { return true }
        if node.path != path { return true }
        while node.id != Self.rootID, let parent = nodes[node.parent] {
            if (nameChanges[node.parent]?[Self.fold(node.name)]?.underway ?? 0) > 0 { return true }
            node = parent
        }
        return false
    }

    /// The node for a bridge entry at parent/name: the same id as before if
    /// the path was known, its facts brought up to date.
    private func upsert(_ entry: BridgeEntry, parent: UInt64) -> UInt64 {
        guard let dir = nodes[parent] else { return 0 }
        let path = Self.join(dir.path, entry.name)
        if let id = byPath[Self.fold(path)], var node = nodes[id] {
            if node.unsent || writing[id]?.dirty == true { return id } // this Mac's copy is newer
            node.name = entry.name
            node.isDirectory = entry.isDirectory
            node.size = UInt64(max(0, entry.size))
            node.modified = entry.modified
            node.created = entry.created ?? entry.modified
            node.fileId = entry.id
            node.version = entry.version
            node.local = entry.local
            node.readOnly = entry.readOnly
            nodes[id] = node
            return id
        }
        return insert(entry, parent: parent).id
    }

    @discardableResult
    private func insert(_ entry: BridgeEntry, parent: UInt64) -> Node {
        var node = insert(name: entry.name, parent: parent, isDirectory: entry.isDirectory, size: UInt64(max(0, entry.size)),
                          modified: entry.modified, fileId: entry.id, version: entry.version, localOnly: false, unsent: false)
        node.local = entry.local
        node.readOnly = entry.readOnly
        node.created = entry.created ?? entry.modified
        nodes[node.id] = node
        return node
    }

    private func insert(name: String, parent: UInt64, isDirectory: Bool, size: UInt64, modified: Date,
                        fileId: String?, version: String, localOnly: Bool, unsent: Bool) -> Node {
        let path = Self.join(nodes[parent]?.path ?? "/", name)
        let id = byPath[Self.fold(path)] ?? { defer { nextID += 1 }; return nextID }()
        let node = Node(id: id, parent: parent, name: name, path: path, isDirectory: isDirectory, size: size,
                        modified: modified, created: modified, fileId: fileId, version: version, localOnly: localOnly,
                        unsent: unsent, children: nodes[id]?.children, listedAt: nodes[id]?.listedAt)
        nodes[id] = node
        byPath[Self.fold(path)] = id
        nodes[parent]?.children?[Self.fold(name)] = id
        return node
    }

    /// A rename: the same id at the new path, and everything beneath it
    /// rebased (folders keep their contents).
    private func move(_ id: UInt64, from: UInt64, to: UInt64, newName: String) {
        guard var node = nodes[id], let parent = nodes[to] else { return }
        nodes[from]?.children?[Self.fold(node.name)] = nil
        let oldPath = node.path
        let newPath = Self.join(parent.path, newName)
        node.name = newName
        node.parent = to
        node.path = newPath
        nodes[id] = node
        nodes[to]?.children?[Self.fold(newName)] = id
        for (key, childID) in byPath where key == Self.fold(oldPath) || key.hasPrefix(Self.fold(oldPath) + "/") {
            byPath[key] = nil
            guard var child = nodes[childID] else { continue }
            if childID != id { child.path = newPath + child.path.dropFirst(oldPath.count) }
            nodes[childID] = childID == id ? node : child
            byPath[Self.fold(childID == id ? newPath : child.path)] = childID
        }
        // A folder moved with a document in it set aside: on the server the
        // document went with it.
        if !setAside.isEmpty {
            let old = Self.fold(oldPath)
            for (key, aside) in setAside where key.hasPrefix(old + "/") {
                setAside[key] = nil
                setAside[Self.fold(newPath) + key.dropFirst(old.count)] = aside
                if let original = nodes[aside]?.setAsideFrom, original.count > oldPath.count {
                    nodes[aside]?.setAsideFrom = newPath + original.dropFirst(oldPath.count)
                }
            }
        }
    }

    private func drop(_ id: UInt64, fromParent: Bool = true) {
        guard let node = nodes[id], id != Self.rootID else { return }
        if fromParent { nodes[node.parent]?.children?[Self.fold(node.name)] = nil }
        for (key, childID) in byPath where key == Self.fold(node.path) || key.hasPrefix(Self.fold(node.path) + "/") {
            byPath[key] = nil
            nodes[childID] = nil
            writing[childID] = nil
            if !heldEmpty.isEmpty { heldEmpty.remove(childID) }
        }
        nodes[id] = nil
        if !setAside.isEmpty { setAside = setAside.filter { nodes[$0.value] != nil } }
    }

    // MARK: - Folders made here

    /// A folder made here goes to the server in the background. Finder
    /// waited 0.6–1 s for each before: the server's make, then a pass of the
    /// app's mirror begun after it (the bridge answers once its listing
    /// has the folder) — after any pass already under way. A folder tree
    /// copied in spent over a minute a hundred folders on that alone.
    ///
    /// Until the server and the mirror both have it, its name is changing
    /// (`changing`): a listing of its folder meanwhile, which cannot have it
    /// yet, does not take it away. A folder made inside one still being made
    /// goes once its parent has; folders side by side go together, and share
    /// the mirror's passes.
    private func startMaking(_ id: UInt64) {
        guard let node = nodes[id] else { return }
        let key = Self.fold(node.path)
        let names = makes[key]?.names ?? changing([(node.parent, node.name)])
        let path = node.path
        let task = Task { try await self.make(id, at: path) }
        makes[key] = Make(id: id, path: path, names: names, task: task)
    }

    private func make(_ id: UInt64, at path: String) async throws {
        let key = Self.fold(path)
        do {
            try await madeFirst([(path as NSString).deletingLastPathComponent], under: false)
            let entry = try await wrap { try await self.bridge.mkdir(path) }
            if nodes[id]?.path == path {
                nodes[id]?.readOnly = entry.readOnly
                nodes[id]?.local = entry.local
            }
            if let made = makes.removeValue(forKey: key) { doneChanging(made.names) }
        } catch {
            failedMaking(key)
            throw error
        }
    }

    /// The server would not make it, or could not be reached. Empty, it
    /// goes, as it would have had Finder waited: the kernel is told, and
    /// Finder's next look no longer has it. With something in it already
    /// — a copy going on — it stays, and its make is tried again by whatever
    /// needs it next, or the next sync; what is in it is not lost.
    private func failedMaking(_ key: String) {
        guard let made = makes[key] else { return }
        guard let node = nodes[made.id], node.path == made.path, (node.children ?? [:]).isEmpty else { return }
        makes[key] = nil
        doneChanging(made.names)
        drop(node.id)
        changed?([node.id, node.parent], false)
    }

    /// Waits until the server has every folder made here at or above any of
    /// `paths` — and, `under`, in them: a folder moving takes along what is
    /// being made inside it, so that goes first. A make that failed and was
    /// kept is tried once more; failing again, it is this call's failure.
    private func madeFirst(_ paths: [String], under: Bool = true) async throws {
        let folded = paths.map(Self.fold)
        var retried: Set<String> = []
        while !makes.isEmpty {
            let waiting = makes.filter { key, _ in
                folded.contains { path in
                    key == path || Self.isWithin(path, key) || (under && Self.isWithin(key, path))
                }
            }
            // Outermost first: those inside wait for it anyway.
            guard let (key, make) = waiting.min(by: { $0.key.count < $1.key.count }) else { return }
            do {
                try await make.task.value
            } catch {
                guard makes[key]?.task == make.task else { continue }
                if retried.contains(key) { throw error }
                retried.insert(key)
                startMaking(make.id)
            }
        }
    }

    /// Whether folded `path` is inside folded `folder`.
    private static func isWithin(_ path: String, _ folder: String) -> Bool {
        folder == "/" ? path != "/" : path.hasPrefix(folder + "/")
    }

    private func removeFromServer(_ node: Node) async throws {
        if node.unsent {
            // Never sent — still being written, or one of Finder's empty ones
            // removed as the file it stood for comes: the server never had it.
            await staging.remove(node.id)
            writing[node.id] = nil
            heldEmpty.remove(node.id)
            return
        }
        try await wrap { try await self.bridge.delete(node.path) }
    }

    /// Copy on write: a file on the server brought here whole before its
    /// first change, read through its reader in pieces.
    private func stage(_ id: UInt64) async throws {
        if await staging.contains(id) { return }
        guard let node = nodes[id] else { throw VolumeError.posix(ESTALE) }
        if node.unsent || node.fileId == nil {
            try await wrap { _ = try await self.staging.create(id) }
            return
        }
        let source = try await reader(for: node)
        try await wrap {
            try await self.staging.materialize(id, size: node.size) { offset, count in
                try await source.read(offset: offset, length: count)
            }
        }
    }

    private func reader(for node: Node) async throws -> any ByteSource {
        let key = "\(node.fileId ?? node.path)\u{0}\(node.version)"
        if let at = readers.firstIndex(where: { $0.key == key }) {
            let known = readers.remove(at: at)
            readers.append(known)
            return known.source
        }
        let entry = BridgeEntry(name: node.name, isDirectory: false, id: node.fileId, size: Int64(node.size),
                                modified: node.modified, version: node.version, local: node.local)
        let source = try await wrap { try await self.bridge.reader(for: entry) }
        if let raced = readers.first(where: { $0.key == key }) { return raced.source }
        readers.append((key, source))
        if readers.count > Self.readersKept {
            // The longest unread lets go of its read-ahead.
            let dropped = readers.removeFirst().source
            Task { await dropped.close() }
        }
        return source
    }

    // MARK: - Helpers

    private static func `public`(_ node: Node) -> VolumeNode {
        VolumeNode(id: node.id, parent: node.parent, name: node.name, isDirectory: node.isDirectory, size: node.size,
                   modified: node.modified, created: node.created, localOnly: node.localOnly, readOnly: node.readOnly)
    }

    private static func isRootMarker(_ node: Node) -> Bool {
        node.parent == rootID && LocalOnly.rootMarkers.contains(node.name)
    }

    /// Names compare as Finder compares them: ignoring case, and the
    /// Unicode form a name happened to be typed in — and as the server
    /// stores them, without spaces at either end (`stored`).
    static func fold(_ path: String) -> String {
        trimmedSegments(path).precomposedStringWithCanonicalMapping.lowercased()
    }

    /// A name as the server will keep it: without the whitespace at either
    /// end that it trims from every file and folder name (JavaScript's
    /// `trim`, lib/folder-ops.js). Made here as asked, "Selects " would be
    /// "Selects" on the server, and the folder Finder had just made could
    /// not be found under the name it made it with — so Finder stopped the
    /// copy with "its name is too long or includes characters that are
    /// invalid". macOS's own names are left as they are — "Icon\r" is a
    /// folder's custom icon, not "Icon" — but for the AppleDouble half of a
    /// file, which follows the file's: "._Selects " is "._Selects".
    static func stored(_ name: String) -> String {
        if name.hasPrefix("._") { return "._" + stored(String(name.dropFirst(2))) }
        return LocalOnly.names.contains(name) ? name : name.trimmingCharacters(in: serverTrims)
    }

    /// What JavaScript's `trim` takes: its WhiteSpace and LineTerminator.
    static let serverTrims = CharacterSet(charactersIn:
        "\u{9}\u{A}\u{B}\u{C}\u{D}\u{20}\u{A0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}"
        + "\u{2007}\u{2008}\u{2009}\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}")

    /// Each segment of a path as `stored` makes it. Most paths have nothing
    /// to trim, and are returned as they are without being split.
    private static func trimmedSegments(_ path: String) -> String {
        var previous: Unicode.Scalar = "/"
        var edge = false
        for scalar in path.unicodeScalars {
            if (previous == "/" && serverTrims.contains(scalar)) || (scalar == "/" && serverTrims.contains(previous)) {
                edge = true
                break
            }
            previous = scalar
        }
        guard edge || path.unicodeScalars.last.map(serverTrims.contains) == true else { return path }
        return path.split(separator: "/", omittingEmptySubsequences: false)
            .map { stored(String($0)) }
            .joined(separator: "/")
    }

    static func join(_ parent: String, _ name: String) -> String {
        parent == "/" ? "/\(name)" : "\(parent)/\(name)"
    }

    /// Any error, as the kernel wants it.
    private func wrap<T>(_ body: () async throws -> T) async throws -> T {
        do {
            return try await body()
        } catch let failure as BridgeFailure {
            throw VolumeError.posix(failure.errno)
        } catch let failure as StagingArea.Failure {
            if case let .posix(code) = failure { throw VolumeError.posix(code) }
            throw VolumeError.posix(EIO)
        } catch let failure as LocalStore.Failure {
            if case let .posix(code) = failure { throw VolumeError.posix(code) }
            throw VolumeError.posix(EIO)
        } catch let error as VolumeError {
            throw error
        } catch is CancellationError {
            throw VolumeError.posix(EINTR)
        } catch {
            throw VolumeError.posix(EIO)
        }
    }
}

/// Names a file system accepts.
enum LocalOnlyPolicy {
    static func isValidName(_ name: String) -> Bool {
        !name.isEmpty && name != "." && name != ".." && !name.contains("/") && name.utf8.count <= 255
    }
}
