import Testing
import Foundation
@testable import OnyxKit

// MARK: - Fixtures

private func item(_ id: String, _ name: String, in folder: String = "", created: Int64? = nil,
                  updated: Int64? = nil, hash: String? = nil, version: Int = 1, size: Int64? = 10,
                  mime: String? = "image/png") -> FileItem {
    FileItem(id: id, name: name, folder: folder, kind: "image", mime: mime, size: size, url: nil,
             storageKey: nil, thumbnailUrl: nil, tags: [], notes: nil, caption: nil, visibility: "org",
             version: version, contentHash: hash, createdBy: nil,
             createdAt: created.map(EpochMillis.init), updatedAt: updated.map(EpochMillis.init),
             deletedAt: nil, seq: nil)
}

private func replica(_ items: [FileItem], folders: [String]? = nil) -> Replica {
    var r = Replica()
    r.apply(changed: items, deleted: [], folders: folders)
    return r
}

private func names(_ entries: [MirrorEntry]?) -> [String] { entries?.map(\.name) ?? [] }

// MARK: - MirrorIndex

/// The paths the mount hands to Finder. A name that is not a legal file name,
/// or two that Finder takes for one, loses a file from view without an error
/// anywhere — so each rule is pinned.
struct MirrorIndexTests {

    @Test func serverNamesBecomeFileNames() {
        let index = MirrorIndex(replica([
            item("1", "Q1/Q2 plan.pdf"),
            item("2", "bell\u{7}\u{0}tab\u{9}.txt"),
            item("3", ""),
            item("4", ".", created: 1),
            item("5", "..", created: 2),
            item("6", "\u{1}\u{1F}"),
            item("7", "👨‍👩‍👧 family.png"),
            item("8", "del\u{7F}\u{85}.png"),
        ]))
        let byID = { (id: String) in index.file(id: id)?.name }
        #expect(byID("1") == "Q1:Q2 plan.pdf")
        #expect(byID("2") == "belltab.txt")
        #expect(byID("7") == "👨‍👩‍👧 family.png", "a joiner is part of an emoji, not a control character")
        #expect(byID("8") == "del.png")
        // Four with no usable name: one keeps "Untitled", the rest are numbered.
        let untitled = ["3", "4", "5", "6"].compactMap(byID)
        #expect(Set(untitled) == ["Untitled", "Untitled (2)", "Untitled (3)", "Untitled (4)"])
        for entry in index.files(under: "") {
            #expect(!entry.name.contains("/"))
            #expect(!entry.name.unicodeScalars.contains { $0.properties.generalCategory == .control })
            #expect(!["", ".", ".."].contains(entry.name))
        }
    }

    @Test func folderSegmentsAreMadeSafeToo() throws {
        // Replica.clean keeps "." and ".." segments and control characters; the
        // mount must not hand either to a file system.
        let index = MirrorIndex(replica([item("a", "a.png", in: "../x/\u{7}Bell/.")]))
        let path = try #require(index.file(id: "a")?.path)
        #expect(path == "Untitled/x/Bell/Untitled/a.png")
        #expect(MirrorIndex.normalize(path) == path)
        #expect(index.entry(at: "Untitled/x/Bell")?.isFolder == true)
    }

    @Test func namesThatDifferOnlyInCaseAreNumberedOldestFirst() {
        let index = MirrorIndex(replica([
            item("b", "report.pdf", created: 200),
            item("a", "Report.pdf", created: 100),
            item("c", "REPORT.PDF", created: 300),
        ]))
        #expect(index.file(id: "a")?.name == "Report.pdf", "the oldest keeps its name")
        #expect(index.file(id: "b")?.name == "report (2).pdf")
        #expect(index.file(id: "c")?.name == "REPORT (3).PDF")
    }

    @Test func tiesAreBrokenByDateThenId() {
        // No dates at all: the id decides. A dated file outranks an undated one.
        let undated = MirrorIndex(replica([item("z", "x.png"), item("m", "x.png")]))
        #expect(undated.file(id: "m")?.name == "x.png")
        #expect(undated.file(id: "z")?.name == "x (2).png")
        let mixed = MirrorIndex(replica([item("a", "x.png"), item("b", "x.png", created: 5)]))
        #expect(mixed.file(id: "b")?.name == "x.png")
        #expect(mixed.file(id: "a")?.name == "x (2).png")
        let sameDate = MirrorIndex(replica([item("q", "x.png", created: 5), item("p", "x.png", created: 5)]))
        #expect(sameDate.file(id: "p")?.name == "x.png")
    }

    @Test func aFolderKeepsItsNameAgainstAFile() {
        // Even an older file yields: renaming the folder would move every path
        // beneath it.
        let index = MirrorIndex(replica([
            item("f", "assets", created: 1),
            item("g", "Notes.txt", created: 1),
            item("in", "logo.png", in: "Assets", created: 9),
            item("n", "n.md", in: "notes.TXT"),
        ]))
        #expect(names(index.children(of: "")) == ["Assets", "notes.TXT", "assets (2)", "Notes (2).txt"])
        #expect(index.entry(at: "Assets/logo.png")?.fileId == "in")
        #expect(index.entry(at: "notes.TXT/n.md")?.fileId == "n")
        #expect(index.entry(at: "assets (2)")?.fileId == "f")
    }

    @Test func foldersThatDifferOnlyInCaseAreNumberedAndTheirFilesFollow() {
        let index = MirrorIndex(replica([
            item("a", "a.png", in: "Brand/Logos"),
            item("b", "b.png", in: "brand/logos"),
        ]))
        #expect(names(index.children(of: "")) == ["Brand", "brand (2)"])
        #expect(index.file(id: "a")?.path == "Brand/Logos/a.png")
        #expect(index.file(id: "b")?.path == "brand (2)/logos/b.png")
        #expect(index.folderCount == 4)
    }

    /// A folder shown under a name of its own keeps the server's, which its
    /// write routes take (DriveWriter.serverFolder); one shown as the server
    /// names it has nothing extra.
    @Test func aNumberedFolderKeepsTheServersPath() {
        let index = MirrorIndex(replica([
            item("a", "a.png", in: "Brand/Logos"),
            item("b", "b.png", in: "brand/logos"),
        ]))
        #expect(index.entry(at: "brand (2)")?.apiPath == "brand")
        #expect(index.entry(at: "brand (2)/logos")?.apiPath == "brand/logos")
        #expect(index.entry(at: "Brand")?.serverPath == nil)
        #expect(index.entry(at: "Brand/Logos")?.apiPath == "Brand/Logos")
    }

    @Test func aNewFolderNeverTakesTheNameOfOneThatWasThere() {
        // "PHOTOS" sorts before "Photos" byte for byte, and its file is
        // older (moved in from elsewhere). Neither matters: Photos was here
        // first, and its Finder paths and pins stay where they were.
        var r = Replica()
        r.apply(changed: [item("p", "a.jpg", in: "Photos", created: 100)], deleted: [], folders: ["Photos"], cursor: 10)
        r.apply(changed: [item("n", "b.jpg", in: "PHOTOS", created: 50)], deleted: [], folders: ["Photos", "PHOTOS"],
                cursor: 20)
        let index = MirrorIndex(r)
        #expect(names(index.children(of: "")) == ["Photos", "PHOTOS (2)"])
        #expect(index.files(under: "Photos").map(\.fileId) == ["p"])
        #expect(index.entry(at: "PHOTOS (2)/b.jpg")?.fileId == "n")
    }

    @Test func foldersSeenTogetherGoOldestFilesFirst() {
        // A Mac fetching the drive for the first time sees both at once. The
        // one holding the older files — at any depth — keeps the name, as it
        // has on every Mac that saw it first; an empty one comes last.
        let index = MirrorIndex(replica([
            item("p", "a.jpg", in: "Photos/2020", created: 100),
            item("n", "b.jpg", in: "PHOTOS", created: 900),
        ], folders: ["photos"]))
        #expect(names(index.children(of: "")) == ["Photos", "PHOTOS (2)", "photos (3)"])
        #expect(index.entry(at: "Photos/2020/a.jpg")?.fileId == "p")
    }

    @Test func theModifiedTimeMovesWithEveryChangeToAFile() throws {
        // rclone takes a cached file as current while its size and this time
        // match. A frame re-rendered to the same size must not match.
        let old = try #require(MirrorIndex(replica([item("old", "frame.dpx", created: 1_000_000, updated: 1_000_000)]))
            .entry(at: "frame.dpx"))
        let replaced = try #require(MirrorIndex(replica([item("new", "frame.dpx", created: 2_000_000,
                                                              updated: 2_000_000)])).entry(at: "frame.dpx"))
        #expect(old.size == replaced.size)
        #expect(DAVResponder.httpDate(old.modified) != DAVResponder.httpDate(replaced.modified))
        let rewritten = try #require(MirrorIndex(replica([item("old", "frame.dpx", created: 1_000_000,
                                                               updated: 1_500_000, version: 2)])).entry(at: "frame.dpx"))
        #expect(DAVResponder.httpDate(old.modified) != DAVResponder.httpDate(rewritten.modified))
    }

    @Test func aSuffixNeverTakesARealName() {
        let index = MirrorIndex(replica([
            item("1", "a.png", created: 1),
            item("2", "A.png", created: 2),
            item("3", "a (2).png", created: 3),
            item("4", "a.png", created: 4),
            item("5", "A (3).PNG", created: 5),
        ]))
        #expect(index.file(id: "1")?.name == "a.png")
        #expect(index.file(id: "3")?.name == "a (2).png", "a real name is never displaced by a generated one")
        #expect(index.file(id: "5")?.name == "A (3).PNG")
        #expect(index.file(id: "2")?.name == "A (4).png")
        #expect(index.file(id: "4")?.name == "a (5).png")
        let folded = index.files(under: "").map { $0.name.lowercased() }
        #expect(Set(folded).count == folded.count)
    }

    @Test func sanitizedNamesThatMeetAreNumbered() {
        let index = MirrorIndex(replica([item("1", "a/b", created: 1), item("2", "a:b", created: 2)]))
        #expect(index.file(id: "1")?.name == "a:b")
        #expect(index.file(id: "2")?.name == "a:b (2)")
    }

    @Test func suffixesGoBeforeTheExtension() {
        #expect(MirrorIndex.suffixed("a.png", 2, isFolder: false) == "a (2).png")
        #expect(MirrorIndex.suffixed("archive.tar.gz", 3, isFolder: false) == "archive.tar (3).gz")
        #expect(MirrorIndex.suffixed("notes", 2, isFolder: false) == "notes (2)")
        #expect(MirrorIndex.suffixed(".env", 2, isFolder: false) == ".env (2)")
        #expect(MirrorIndex.suffixed("trailing.", 2, isFolder: false) == "trailing. (2)")
        #expect(MirrorIndex.suffixed("v1.2", 2, isFolder: true) == "v1.2 (2)", "a folder has no extension")
    }

    @Test func theSameReplicaAlwaysGivesTheSamePaths() {
        var items: [FileItem] = []
        for i in 0..<200 {
            // Plenty of collisions, several folders, some dates missing.
            items.append(item("id-\(i)", i % 3 == 0 ? "Clip.MOV" : "clip.mov", in: ["", "A", "a", "A/b"][i % 4],
                              created: i % 5 == 0 ? nil : Int64(1000 - i)))
        }
        let forward = MirrorIndex(replica(items))
        let backward = MirrorIndex(replica(items.reversed()))
        #expect(forward.files(under: "") == backward.files(under: ""))
        for path in ["", "A", "a (2)", "A/b"] {
            #expect(forward.children(of: path) == backward.children(of: path))
        }
        #expect(forward.fileCount == 200)
    }

    @Test func lookupsForgiveSlashesAndCaseButNotDots() throws {
        let index = MirrorIndex(replica([item("a", "Plan.pdf", in: "Campaigns/2026")]))
        #expect(index.entry(at: "Campaigns/2026/Plan.pdf")?.fileId == "a")
        #expect(index.entry(at: "/Campaigns//2026/Plan.pdf/")?.fileId == "a")
        #expect(index.entry(at: "campaigns/2026/PLAN.PDF")?.path == "Campaigns/2026/Plan.pdf",
                "a case-insensitive hit answers with the real path")
        #expect(index.entry(at: "Campaigns/2026/../2026/Plan.pdf") == nil)
        #expect(index.entry(at: "./Campaigns") == nil)
        #expect(index.entry(at: "..") == nil)
        #expect(index.entry(at: "Campaigns/2027") == nil)
        #expect(index.entry(at: "Campaigns/2026/Plan.pdf/more") == nil)
        let folder = try #require(index.entry(at: "CAMPAIGNS/"))
        #expect(folder.isFolder && folder.path == "Campaigns" && folder.name == "Campaigns")
        #expect(folder.fileId == nil && folder.etag == nil && folder.size == 0 && folder.mime == nil)
        // Unicode normalization does not matter either: "é" composed or not.
        let accented = MirrorIndex(replica([item("e", "caf\u{E9}.txt")]))
        #expect(accented.entry(at: "cafe\u{301}.txt")?.fileId == "e")
    }

    @Test func normalizeCleansOrRefuses() {
        #expect(MirrorIndex.normalize("") == "")
        #expect(MirrorIndex.normalize("/") == "")
        #expect(MirrorIndex.normalize("//a///b//") == "a/b")
        #expect(MirrorIndex.normalize("a/./b") == nil)
        #expect(MirrorIndex.normalize("a/../b") == nil)
        #expect(MirrorIndex.normalize("a/..b/c.") == "a/..b/c.", "only whole segments are dots")
    }

    @Test func theRootIsTheDriveItself() throws {
        let empty = MirrorIndex(Replica(), emptyFolderDate: Date(timeIntervalSince1970: 42))
        for path in ["", "/", "//"] {
            let root = try #require(empty.entry(at: path))
            #expect(root.kind == .folder && root.name == "" && root.path == "")
            #expect(root.modified == Date(timeIntervalSince1970: 42))
        }
        #expect(empty.children(of: "") == [])
        #expect(empty.files(under: "").isEmpty)
        #expect(empty.fileCount == 0 && empty.folderCount == 0)
    }

    @Test func childrenListFoldersFirstInFindersOrder() {
        let index = MirrorIndex(replica([
            item("1", "file10.png"), item("2", "file2.png"), item("3", "File1.png"),
            item("4", "x.png", in: "beta"), item("5", "x.png", in: "Alpha"), item("6", "x.png", in: "gamma 10"),
            item("7", "x.png", in: "gamma 9"), item("8", "x.png", in: "Alpha/inner"),
        ]))
        #expect(names(index.children(of: "")) == ["Alpha", "beta", "gamma 9", "gamma 10",
                                                   "File1.png", "file2.png", "file10.png"])
        #expect(names(index.children(of: "alpha")) == ["inner", "x.png"])
        #expect(index.children(of: "Alpha")?.first?.path == "Alpha/inner")
        #expect(index.children(of: "file2.png") == nil, "a file has no children")
        #expect(index.children(of: "missing") == nil)
        #expect(index.children(of: "../x") == nil)
    }

    @Test func filesUnderAFolderReachEveryDepth() {
        let index = MirrorIndex(replica([
            item("root", "r.png"),
            item("a", "a.png", in: "A"),
            item("ab", "ab.png", in: "A/B"),
            item("abc", "abc.png", in: "A/B/C"),
            item("other", "o.png", in: "AA"),
        ], folders: ["A/Empty"]))
        #expect(Set(index.files(under: "").compactMap(\.fileId)) == ["root", "a", "ab", "abc", "other"])
        #expect(index.files(under: "A").compactMap(\.fileId) == ["a", "ab", "abc"],
                "a folder's own files, then its subfolders'")
        #expect(index.files(under: "/a/b/").compactMap(\.fileId) == ["ab", "abc"])
        #expect(index.files(under: "A/Empty").isEmpty)
        #expect(index.files(under: "A/a.png").isEmpty, "a file is not a folder")
        #expect(index.files(under: "nowhere").isEmpty)
        #expect(index.files(under: "A/../AA").isEmpty)
        let pinnable: any PinnableIndex = index
        #expect(pinnable.files(under: "AA").map(\.path) == ["AA/o.png"])
        #expect(pinnable.file(id: "abc")?.path == "A/B/C/abc.png")
        #expect(pinnable.file(id: "nope") == nil)
        // A folder with nothing in it is still a folder; a missing one is not.
        for folder in ["", "A", "/a/b/", "A/Empty"] { #expect(pinnable.hasFolder(at: folder), "\(folder)") }
        for other in ["A/a.png", "nowhere", "A/../AA", "A/Emp"] { #expect(!pinnable.hasFolder(at: other), "\(other)") }
    }

    @Test func datesComeFromTheFilesBeneath() throws {
        let fallback = Date(timeIntervalSince1970: 7)
        let index = MirrorIndex(replica([
            item("old", "old.png", in: "A", created: 1_000, updated: 5_000),
            item("new", "new.png", in: "A/B/C", created: 9_000),
            item("none", "none.png", in: "D"),
        ], folders: ["Empty"]), emptyFolderDate: fallback)
        let ms = { (v: Int64) in EpochMillis(v).date }
        #expect(index.file(id: "old")?.modified == ms(5_000), "updatedAt wins over createdAt")
        #expect(index.file(id: "new")?.modified == ms(9_000), "createdAt when never updated")
        #expect(index.file(id: "none")?.modified == fallback)
        #expect(index.entry(at: "A")?.modified == ms(9_000), "the newest file at any depth")
        #expect(index.entry(at: "A/B")?.modified == ms(9_000))
        // Nothing beneath it to date it by: its parent's date, not the
        // fallback, which Finder shows as the last day of 1969.
        #expect(index.entry(at: "Empty")?.modified == ms(9_000))
        #expect(index.entry(at: "D")?.modified == fallback)
        #expect(index.entry(at: "")?.modified == ms(9_000))
    }

    @Test func aFilesOwnDatesAreWhatFinderShows() throws {
        var shot = item("shot", "shot.jpg", in: "A", created: 50_000, updated: 60_000)
        shot.fileCreatedAt = EpochMillis(1_000)   // taken years before it was added
        shot.fileModifiedAt = EpochMillis(2_000)
        let plain = item("plain", "plain.jpg", in: "A", created: 40_000, updated: 45_000)
        let index = MirrorIndex(replica([shot, plain]))
        let ms = { (v: Int64) in EpochMillis(v).date }

        let own = try #require(index.file(id: "shot"))
        #expect(own.modified == ms(2_000) && own.created == ms(1_000), "the file's own dates")
        #expect(own.changed == ms(60_000), "when its row changed here, for what waits on the mirror")
        let rows = try #require(index.file(id: "plain"))
        #expect(rows.modified == ms(45_000) && rows.created == ms(40_000) && rows.changed == ms(45_000),
                "without its own, the row's")
        // A folder is as new as the newest change beneath it, not the
        // newest file's own date, which can be years back.
        #expect(index.entry(at: "A")?.modified == ms(60_000))
    }

    @Test func aReplicaSavedBeforeOwnDatesStillDecodes() throws {
        // A replica written by an older build has no fileCreatedAt or
        // fileModifiedAt: they read as nil, and the row's dates stand in.
        let json = #"{ "id": "f", "name": "a.png", "folder": "", "mime": null, "size": 1, "version": 1, "contentHash": null, "createdAt": 5, "updatedAt": 6 }"#
        let file = try JSONDecoder().decode(ReplicaFile.self, from: Data(json.utf8))
        #expect(file.fileCreatedAt == nil && file.fileModifiedAt == nil && file.updatedAt == EpochMillis(6))
    }

    @Test func etagsSizesAndTypesComeFromTheFile() throws {
        let index = MirrorIndex(replica([
            item("h", "h.png", hash: "sha256:abc", version: 4),
            item("v", "v.png", hash: nil, version: 3, size: nil, mime: nil),
            item("e", "e.png", hash: "", version: 2, size: 1_234_567_890_123),
        ]))
        let h = try #require(index.file(id: "h"))
        #expect(h.etag == "sha256:abc" && h.kind == .file && h.fileId == "h" && h.mime == "image/png")
        let v = try #require(index.file(id: "v"))
        #expect(v.etag == "v3" && v.size == 0 && v.mime == nil)
        let e = try #require(index.file(id: "e"))
        #expect(e.etag == "v2", "an empty hash is no hash")
        #expect(e.size == 1_234_567_890_123)
        #expect(index.file(id: "missing") == nil)
    }

    @Test func countsAndPathsHoldTogether() {
        let index = MirrorIndex(replica([
            item("1", "a.png", in: "X/Y"), item("2", "b.png", in: "X"), item("3", "c.png"),
        ], folders: ["Z"]))
        #expect(index.fileCount == 3)
        #expect(index.folderCount == 3)
        for file in index.files(under: "") {
            #expect(!file.path.hasPrefix("/") && !file.path.hasSuffix("/"))
            #expect(index.entry(at: file.path) == file)
            #expect(Replica.lastComponent(file.path) == file.name)
        }
    }

    @Test func aDeepDriveBuildsOnAConcurrencyThread() async {
        // DriveMirror builds off its actor, on a thread with a small stack; a
        // walk that recursed per level would overflow it here.
        let deep = (0..<1_500).map { "level \($0)" }.joined(separator: "/")
        let r = replica([item("bottom", "b.png", in: deep, created: 3_000), item("top", "t.png", created: 1_000)])
        let index = await Task.detached { MirrorIndex(r) }.value
        #expect(index.folderCount == 1_500)
        #expect(index.file(id: "bottom")?.path == deep + "/b.png")
        #expect(index.entry(at: "level 0")?.modified == EpochMillis(3_000).date)
        #expect(index.files(under: "").compactMap(\.fileId) == ["top", "bottom"])
        #expect(index.files(under: "level 0/level 1").compactMap(\.fileId) == ["bottom"])
    }

    @Test func aHundredThousandFilesBuildQuickly() {
        var items: [FileItem] = []
        items.reserveCapacity(100_000)
        for i in 0..<100_000 {
            // Hundreds of folders two deep, and a crowd of clashing names in the root.
            let folder = i % 10 == 0 ? "" : "Projects \(i % 50)/Shot \(i % 1_000)"
            items.append(item("id-\(i)", "frame \(i % 5_000).exr", in: folder, created: Int64(i)))
        }
        let r = replica(items)
        let started = Date()
        let index = MirrorIndex(r)
        let took = Date().timeIntervalSince(started)
        #expect(index.fileCount == 100_000)
        #expect(index.folderCount == r.folders.count)
        let top = r.children(of: "")
        #expect(index.children(of: "")?.count == top.folders.count + top.files.count)
        #expect(index.entry(at: "projects 1/shot 1/FRAME 1.EXR")?.fileId == "id-1")
        // Debug build; generous, to catch a quadratic step rather than to time it.
        #expect(took < 20, "built in \(took)s")
    }

    @Test func theIndexAddsUpItsBytesAndWalksEveryFolder() {
        let index = MirrorIndex(replica([
            item("a", "a.png", in: "X/Y", hash: "h-a", size: 10),
            item("b", "b.png", in: "X", size: nil),
            item("c", "c.png", hash: "", size: 5),
        ], folders: ["Empty"]))
        #expect(index.byteCount == 15, "a file with no size counts as none")
        #expect(index.allFolders.map(\.path) == ["", "Empty", "X", "X/Y"], "the drive first, then depth-first")
        #expect(index.allFolders.allSatisfy { $0.isFolder })
        #expect(index.authoritative(false).allFolders.count == 4)
        // The content hash rides along, apart from the etag, which falls
        // back to the version.
        #expect(index.file(id: "a")?.contentHash == "h-a")
        #expect(index.file(id: "b")?.contentHash == nil && index.file(id: "b")?.etag == "v1")
        #expect(index.file(id: "c")?.contentHash == nil, "an empty hash is none")
        #expect(MirrorIndex(Replica()).allFolders.map(\.path) == [""])
    }
}

// MARK: - A stub server

/// Canned answers for one test, at a host of its own, so tests running in
/// parallel never see each other's requests.
private final class MirrorStubServer: @unchecked Sendable {
    let host = "\(UUID().uuidString.lowercased()).mirror.test"
    private let lock = NSLock()
    private var pages: [Int64: DeltaPage] = [:]
    private var links: [String: String] = [:]
    private var delay: TimeInterval = 0
    private var linkDelay: TimeInterval = 0
    private var refusal: (status: Int, body: String)?
    private var log: [URL] = []
    /// Pages sent without their folder list: asked for under its own tag.
    private var leftOut = 0

    private static let lock = NSLock()
    nonisolated(unsafe) private static var servers: [String: MirrorStubServer] = [:]

    init() { Self.lock.withLock { Self.servers[host] = self } }
    deinit { Self.lock.withLock { _ = Self.servers.removeValue(forKey: host) } }

    static func server(for url: URL?) -> MirrorStubServer? {
        guard let host = url?.host else { return nil }
        return lock.withLock { servers[host] }
    }

    func page(at cursor: Int64, _ page: DeltaPage) { lock.withLock { pages[cursor] = page } }
    func link(_ id: String, json: String) { lock.withLock { links[id] = json } }
    func slow(_ seconds: TimeInterval) { lock.withLock { delay = seconds } }
    func slowLinks(_ seconds: TimeInterval) { lock.withLock { linkDelay = seconds } }
    /// Every delta request answered with this, until set to nil.
    func refuseDelta(_ status: Int?, body: String = #"{"error":"No access to this drive"}"#) {
        lock.withLock { refusal = status.map { ($0, body) } }
    }
    var requests: [URL] { lock.withLock { log } }
    func requests(to path: String) -> [URL] { requests.filter { $0.path == path } }
    var foldersLeftOut: Int { lock.withLock { leftOut } }
    /// A parameter of the last delta request.
    func lastDelta(_ name: String) -> String? {
        requests(to: "/api/files/delta").last.flatMap {
            URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == name }?.value
        }
    }

    func respond(to url: URL) -> (status: Int, body: Data, delay: TimeInterval) {
        lock.withLock {
            log.append(url)
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            if url.path == "/api/files/delta" {
                if let refusal { return (refusal.status, Data(refusal.body.utf8), delay) }
                let cursor = query.first { $0.name == "cursor" }.flatMap { Int64($0.value ?? "") } ?? -1
                guard let page = pages[cursor] else { return (500, Data(#"{"error":"no page"}"#.utf8), delay) }
                // As the server does: the list left out when the tag sent
                // back is still its tag (lib/sync-scope.js foldersTag).
                let held = query.first { $0.name == "foldersTag" }?.value
                if let tag = page.foldersTag, held == tag {
                    leftOut += 1
                    let lean = DeltaPage(changed: page.changed, deleted: page.deleted, cursor: page.cursor, done: page.done,
                                         scope: page.scope, folders: nil, foldersTag: tag)
                    return (200, try! JSONEncoder().encode(lean), delay)
                }
                return (200, try! JSONEncoder().encode(page), delay)
            }
            let prefix = "/api/space/files/"
            if url.path.hasPrefix(prefix), let json = links[String(url.path.dropFirst(prefix.count))] {
                return (200, Data(json.utf8), delay + linkDelay)
            }
            return (404, Data(#"{"error":"Not found"}"#.utf8), delay)
        }
    }
}

private final class MirrorStubProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool {
        request.url?.host?.hasSuffix(".mirror.test") == true
    }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        guard let url = request.url, let server = MirrorStubServer.server(for: url) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
            return
        }
        let (status, body, delay) = server.respond(to: url)
        let finish = { [self] in
            let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1",
                                           headerFields: ["Content-Type": "application/json"])!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: body)
            client?.urlProtocolDidFinishLoading(self)
        }
        guard delay > 0 else { return finish() }
        // Later, on this thread's run loop rather than by sleeping on it:
        // the protocol thread is shared, and a sleep would hold up every
        // other request — a race a test sets up would never happen.
        RunLoop.current.add(Timer(timeInterval: delay, repeats: false) { _ in finish() }, forMode: .common)
    }
}

/// An OnyxAPI pointed at a stub, signed in with a throwaway token under a
/// keychain service of its own, removed again when the test ends.
private struct MirrorStubbedAPI {
    let server = MirrorStubServer()
    let api: OnyxAPI
    private let tokens: TokenStore

    init() throws {
        tokens = TokenStore(service: "io.onyxfs.tests.mirror.\(UUID().uuidString)", accessGroup: nil)
        try tokens.set("test-token")
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MirrorStubProtocol.self]
        api = OnyxAPI(config: OnyxConfig(baseURL: URL(string: "https://\(server.host)")!), tokens: tokens,
                      session: URLSession(configuration: configuration))
    }

    func tearDown() { tokens.clear() }
}

private func page(_ changed: [FileItem], deleted: [String] = [], cursor: Int64, done: Bool = true,
                  scope: String? = "s1", folders: [String]? = [], foldersTag: String? = nil) -> DeltaPage {
    DeltaPage(changed: changed, deleted: deleted.map { Tombstone(id: $0, seq: cursor) }, cursor: cursor,
              done: done, scope: scope, folders: folders, foldersTag: foldersTag)
}

private func temporaryDirectory() -> URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("onyxkit-mirror-\(UUID().uuidString)")
}

/// The time of day, as a test sets it.
private final class TestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var value = Date(timeIntervalSince1970: 1_000_000)
    var now: Date { lock.withLock { value } }
    func advance(_ seconds: TimeInterval) { lock.withLock { value += seconds } }
}

/// Polls until `condition` holds, for up to five seconds.
private func until(_ condition: () -> Bool) async throws {
    for _ in 0..<2500 {
        if condition() { return }
        try await Task.sleep(nanoseconds: 2_000_000)
    }
    struct TimedOut: Error {}
    throw TimedOut()
}

/// The server's write routes, as far as a rename goes: made on the stub, so
/// that the feed's next page has it.
private struct RenamingRoutes: DriveWriteAPI {
    let renamed: @Sendable (String, String) -> Void
    func updateFile(id: String, name: String?, folder: String?, filespaceId: String?) async throws {
        if let name { renamed(id, name) }
    }
    func deleteFile(id: String) async throws {}
    func setFileCreated(id: String, created: Date) async throws {}
    func createFolder(path: String, filespaceId: String?) async throws {}
    func moveFolder(from: String, to: String, filespaceId: String?) async throws {}
    func deleteFolder(path: String, filespaceId: String?) async throws {}
}

/// What a sync threw, or nil.
private func failure(of mirror: DriveMirror) async -> Error? {
    do { _ = try await mirror.sync(); return nil } catch { return error }
}

/// The feed's own "no access", passed on as it came.
private func isRefusal(_ error: Error?) -> Bool {
    if case let OnyxError.http(status, message)? = error as? OnyxError { return status == 404 && message != nil }
    return false
}

private func isGone(_ error: Error?) -> Bool {
    if case OnyxError.driveGone? = error as? OnyxError { return true }
    return false
}

// MARK: - DriveMirror

/// A drive's replica, synced, kept, and read through. Against a stub server:
/// a scope change and a page boundary are hard to produce on demand from a
/// real one, and costly to get wrong.
struct DriveMirrorTests {
    let server = URL(string: "https://www.onyxfs.io")!

    @Test func aReplicaIsKeptForTheSameAccountOnly() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory().appendingPathComponent("nested/mirrors")
        defer { try? FileManager.default.removeItem(at: dir.deletingLastPathComponent().deletingLastPathComponent()) }
        stub.server.page(at: 0, page([item("a", "a.png", in: "X")], cursor: 7, folders: ["Empty"]))

        let mirror = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                 account: "Me@Example.com", api: { stub.api })
        #expect(await mirror.index.fileCount == 0)
        _ = try await mirror.sync()
        let file = dir.appendingPathComponent("drive.d1.json")
        #expect(FileManager.default.fileExists(atPath: file.path))

        // The same account, however it is capitalised, picks up where it was.
        let again = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                account: "me@example.com", api: { stub.api })
        #expect(await again.index.entry(at: "X/a.png")?.fileId == "a")
        #expect(await again.index.entry(at: "Empty")?.isFolder == true)

        let stored = try JSONDecoder().decode(DriveMirror.Stored.self, from: Data(contentsOf: file))
        #expect(stored.identity == DriveMirror.Identity(server: "https://www.onyxfs.io", account: "me@example.com"))
        #expect(stored.replica.cursor == 7 && stored.replica.scope == "s1")

        // Another account, or another server, starts empty.
        let other = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                account: "someone@example.com", api: { stub.api })
        #expect(await other.index.fileCount == 0)
        let elsewhere = DriveMirror(scope: .drive(id: "d1"), directory: dir,
                                    server: URL(string: "http://localhost:3000")!,
                                    account: "me@example.com", api: { stub.api })
        #expect(await elsewhere.index.fileCount == 0)
        // Another drive has a file of its own.
        let library = DriveMirror(scope: .library, directory: dir, server: server,
                                  account: "me@example.com", api: { stub.api })
        #expect(await library.index.fileCount == 0)
    }

    @Test func aDamagedFileStartsEmpty() async throws {
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Data("{not json".utf8).write(to: dir.appendingPathComponent("library.json"))
        let mirror = DriveMirror(scope: .library, directory: dir, server: server, account: "a@b.c",
                                 api: { OnyxAPI() })
        #expect(await mirror.index.fileCount == 0)
        #expect(await mirror.lastSynced == nil)
    }

    @Test func syncPagesToTheEndAndReportsWhatChanged() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png"), item("b", "b.png", in: "X")], cursor: 10, done: false))
        stub.server.page(at: 10, page([item("c", "c.png", in: "X/Y")], deleted: ["a"], cursor: 20))

        let mirror = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        let diff = try await mirror.sync()
        #expect(Set(diff.updated) == ["b", "c", "folder:X", "folder:X/Y"])
        #expect(diff.deleted == ["a"], "created and deleted within the pass is reported gone")

        let asked = stub.server.requests(to: "/api/files/delta")
        #expect(asked.count == 2)
        for url in asked {
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            #expect(query.contains(URLQueryItem(name: "drive", value: "d1")))
            #expect(query.contains(URLQueryItem(name: "folders", value: "1")))
        }
        let index = await mirror.index
        #expect(index.fileCount == 2)
        #expect(index.entry(at: "X/Y/c.png")?.fileId == "c")
        #expect(await mirror.lastSynced != nil)
        #expect(await mirror.lastError == nil)

        // Nothing new: one request, nothing reported.
        stub.server.page(at: 20, page([], cursor: 20))
        #expect(try await mirror.sync().isEmpty)
        #expect(stub.server.requests(to: "/api/files/delta").count == 3)
    }

    @Test func aScopeChangeStartsOverAndReportsTheNetChange() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png", in: "Gone"), item("b", "b.png", in: "Kept")],
                                     cursor: 20, scope: "s1"))
        let mirror = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()

        // Membership changed: the page after 20 carries a new scope, and the
        // whole drive is fetched again from 0 under it.
        stub.server.page(at: 20, page([], cursor: 21, scope: "s2"))
        stub.server.page(at: 0, page([item("b", "b.png", in: "Kept"), item("c", "c.png", in: "New")],
                                     cursor: 25, done: false, scope: "s2"))
        stub.server.page(at: 25, page([item("d", "d.png")], cursor: 30, scope: "s2"))
        let diff = try await mirror.sync()

        #expect(Set(diff.deleted) == ["a", "folder:Gone"])
        #expect(Set(diff.updated) == ["b", "c", "d", "folder:Kept", "folder:New"],
                "everything is new after a restart, including what was there before")
        #expect(Set(diff.updated).isDisjoint(with: diff.deleted))
        let cursors = stub.server.requests(to: "/api/files/delta").map {
            URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "cursor" }?.value
        }
        #expect(cursors == ["0", "20", "0", "25"])
        let index = await mirror.index
        #expect(Set(index.files(under: "").compactMap(\.fileId)) == ["b", "c", "d"])
        #expect(index.entry(at: "Gone") == nil)

        let stored = try JSONDecoder().decode(DriveMirror.Stored.self,
                                              from: Data(contentsOf: dir.appendingPathComponent("drive.d1.json")))
        #expect(stored.replica.scope == "s2" && stored.replica.cursor == 30)
    }

    @Test func aScopeThatMovesTwiceInOnePassStopsAndStartsOverNextTime() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png")], cursor: 5, scope: "s1"))
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()

        stub.server.page(at: 5, page([], cursor: 6, scope: "s2"))
        stub.server.page(at: 0, page([item("b", "b.png")], cursor: 9, scope: "s3"))
        let diff = try await mirror.sync()
        #expect(diff.isEmpty, "nothing is shown from a fetch that never finished")
        #expect(await mirror.index.entry(at: "a.png") != nil, "the whole tree answers meanwhile")
        #expect(await mirror.isAuthoritative == false, "but nothing is deleted on its strength")
        #expect(stub.server.requests(to: "/api/files/delta").count == 3)

        // The next pass starts over under the current scope, and swaps.
        let next = try await mirror.sync()
        #expect(next.updated == ["b"] && next.deleted == ["a"])
        #expect(await mirror.isAuthoritative)
        #expect(stub.server.requests(to: "/api/files/delta").count == 4)
    }

    @Test func aScopeChangeKeepsTheWholeTreeUntilTheNewOneIsWhole() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png", in: "Gone"), item("b", "b.png", in: "Kept")],
                                     cursor: 20, scope: "s1"))
        let mirror = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()
        #expect(await mirror.isAuthoritative)

        // The access moves, and the fresh fetch fails after its first page.
        stub.server.page(at: 20, page([], cursor: 21, scope: "s2"))
        stub.server.page(at: 0, page([item("b", "b.png", in: "Kept")], cursor: 25, done: false, scope: "s2"))
        await #expect(throws: OnyxError.self) { try await mirror.sync() }
        let during = await mirror.index
        #expect(during.fileCount == 2, "not the half-fetched drive")
        #expect(!during.isAuthoritative)
        let file = dir.appendingPathComponent("drive.d1.json")
        let stored = try JSONDecoder().decode(DriveMirror.Stored.self, from: Data(contentsOf: file))
        #expect(stored.replica.scope == "s1" && stored.replica.files.count == 2 && stored.complete == true,
                "nor is a half-fetched drive written down")

        // A relaunch now still has the whole drive, and fetches afresh.
        let relaunched = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                     account: "me@example.com", api: { stub.api })
        #expect(await relaunched.index.fileCount == 2)
        #expect(await relaunched.isAuthoritative)

        // The next pass goes on from where the fetch stopped, and swaps.
        stub.server.page(at: 25, page([item("c", "c.png", in: "New")], cursor: 30, scope: "s2"))
        let diff = try await mirror.sync()
        #expect(Set(diff.deleted) == ["a", "folder:Gone"])
        #expect(Set(diff.updated) == ["b", "c", "folder:Kept", "folder:New"])
        let after = await mirror.index
        #expect(after.isAuthoritative)
        #expect(Set(after.files(under: "").compactMap(\.fileId)) == ["b", "c"])
        let cursors = stub.server.requests(to: "/api/files/delta").map {
            URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "cursor" }?.value
        }
        #expect(cursors == ["0", "20", "0", "25", "25"])
        let saved = try JSONDecoder().decode(DriveMirror.Stored.self, from: Data(contentsOf: file))
        #expect(saved.replica.scope == "s2" && saved.replica.cursor == 30 && saved.complete == true)
    }

    @Test func aFirstSyncIsNotAuthoritativeUntilItReachesTheEnd() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png")], cursor: 10, done: false))
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        #expect(await mirror.isAuthoritative == false, "nothing fetched yet")
        await #expect(throws: OnyxError.self) { try await mirror.sync() }
        #expect(await mirror.index.entry(at: "a.png") != nil, "shown, having nothing better")
        #expect(await mirror.isAuthoritative == false)

        // Written down so a relaunch resumes it, but not as whole.
        let reopened = DriveMirror(scope: .library, directory: dir, server: server,
                                   account: "me@example.com", api: { stub.api })
        #expect(await reopened.index.fileCount == 1)
        #expect(await reopened.isAuthoritative == false)

        stub.server.page(at: 10, page([item("b", "b.png")], cursor: 20))
        _ = try await reopened.sync()
        #expect(await reopened.isAuthoritative)
        let again = DriveMirror(scope: .library, directory: dir, server: server,
                                account: "me@example.com", api: { stub.api })
        #expect(await again.isAuthoritative)
    }

    @Test func aFirstSyncCutShortDeletesNoOfflineCopy() async throws {
        // Another account's replica on disk, or none: the drive is fetched
        // from the start and the fetch fails partway. The copies of what it
        // has not reached yet are what someone offline is counting on.
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let pins = try PinStore(directory: dir.appendingPathComponent("Pinned"))
        await pins.pin(PinRule(scope: "library", target: .folder(path: "")))
        let downloads = PinStoreTests.FakeDownloads()
        let fixtures = PinStoreTests()
        let whole = PinStoreTests.FakeIndex(["a", "b", "c"].map { fixtures.file($0, "\($0).png") })
        _ = await pins.reconcile(scope: "library", index: whole, download: downloads.download)

        stub.server.page(at: 0, page([item("a", "a.png")], cursor: 10, done: false))
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "someone-else@example.com", api: { stub.api })
        await #expect(throws: OnyxError.self) { try await mirror.sync() }
        let report = await pins.reconcile(scope: "library", index: await mirror.index, download: downloads.download)
        #expect(report.removed == 0)
        for id in ["a", "b", "c"] {
            #expect(await pins.localCopy(scope: "library", fileId: id, etag: nil) != nil, "\(id) kept")
        }
    }

    @Test func aReplicaFromBeforeCompletenessWasKeptIsTrustedOnlyAfterAPass() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        var old = Replica()
        old.apply(changed: [item("a", "a.png")], deleted: [], folders: [], cursor: 10)
        old.scope = "s1"
        let legacy = DriveMirror.Stored(identity: .init(server: server.absoluteString, account: "me@example.com"),
                                        replica: old)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(legacy)) as! [String: Any]
        var fields = json["replica"] as! [String: Any]
        fields["folderSeen"] = nil
        json["replica"] = fields
        #expect(json["complete"] == nil && json["generation"] == nil)
        try JSONSerialization.data(withJSONObject: json).write(to: dir.appendingPathComponent("library.json"))

        let mirror = await DriveMirror.open(scope: .library, directory: dir, server: server,
                                            account: "me@example.com", api: { stub.api })
        #expect(await mirror.index.entry(at: "a.png") != nil)
        #expect(await mirror.isAuthoritative == false, "it may have been a first sync cut short")
        stub.server.page(at: 10, page([], cursor: 12))
        _ = try await mirror.sync()
        #expect(await mirror.isAuthoritative)
    }

    @Test func openReadsWhatSyncWrote() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png", in: "X")], cursor: 7))
        _ = try await DriveMirror.open(scope: .drive(id: "d1"), directory: dir, server: server,
                                       account: "me@example.com", api: { stub.api }).sync()
        let opened = await DriveMirror.open(scope: .drive(id: "d1"), directory: dir, server: server,
                                            account: "ME@example.com", api: { stub.api })
        #expect(await opened.index.entry(at: "X/a.png")?.fileId == "a")
        #expect(await opened.isAuthoritative)
        #expect(await opened.lastSynced == nil, "until it has synced itself")
        let stranger = await DriveMirror.open(scope: .drive(id: "d1"), directory: dir, server: server,
                                              account: "someone@example.com", api: { stub.api })
        #expect(await stranger.index.fileCount == 0)
    }

    @Test func aFolderKeepsItsNameThroughAScopeChange() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("p", "a.jpg", in: "Photos", created: 100)], cursor: 10, folders: ["Photos"]))
        stub.server.page(at: 10, page([item("n", "b.jpg", in: "PHOTOS", created: 50)], cursor: 20,
                                      folders: ["Photos", "PHOTOS"]))
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()
        _ = try await mirror.sync()
        #expect(names(await mirror.index.children(of: "")) == ["Photos", "PHOTOS (2)"])

        // Fetched afresh, both arrive at once, and PHOTOS has the older
        // file; Photos was still here first.
        stub.server.page(at: 20, page([], cursor: 21, scope: "s2"))
        stub.server.page(at: 0, page([item("p", "a.jpg", in: "Photos", created: 100),
                                      item("n", "b.jpg", in: "PHOTOS", created: 50)],
                                     cursor: 25, scope: "s2", folders: ["Photos", "PHOTOS"]))
        _ = try await mirror.sync()
        #expect(await mirror.isAuthoritative)
        #expect(names(await mirror.index.children(of: "")) == ["Photos", "PHOTOS (2)"])
    }

    @Test func aFolderNewToThisMacNeverTakesAPinnedFoldersName() async throws {
        // Photos first appears after the Mac's first fill, and is kept
        // offline. Then the access changes, and the fetch from the start
        // brings an empty PHOTOS, made on the web meanwhile, on its first
        // page — where every folder is "from the start".
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("x", "x.txt", size: 0)], cursor: 10))
        stub.server.page(at: 10, page([item("p", "a.jpg", in: "Photos", created: 100, size: 0)], cursor: 20,
                                      folders: ["Photos"]))
        let mirror = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()
        _ = try await mirror.sync()
        let pins = try PinStore(directory: dir.appendingPathComponent("Pinned"))
        await pins.pin(PinRule(scope: "drive.d1", target: .folder(path: "Photos")))
        let downloads = PinStoreTests.FakeDownloads()
        #expect(await pins.reconcile(scope: "drive.d1", index: await mirror.index,
                                     download: downloads.download).downloaded == 1)

        stub.server.page(at: 20, page([], cursor: 21, scope: "s2"))
        stub.server.page(at: 0, page([item("x", "x.txt", size: 0),
                                      item("p", "a.jpg", in: "Photos", created: 100, size: 0)],
                                     cursor: 25, scope: "s2", folders: ["Photos", "PHOTOS"]))
        _ = try await mirror.sync()
        let index = await mirror.index
        #expect(index.isAuthoritative)
        #expect(names(index.children(of: "")) == ["Photos", "PHOTOS (2)", "x.txt"])
        #expect(index.entry(at: "Photos/a.jpg")?.fileId == "p")
        let pass = await pins.reconcile(scope: "drive.d1", index: index, download: downloads.download)
        #expect(pass.removed == 0)
        #expect(await pins.localCopy(scope: "drive.d1", fileId: "p", etag: nil) != nil)
    }

    @Test func aDriveTheAccountLostIsForgotten() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png", in: "X")], cursor: 7))
        stub.server.link("a", json: #"{"id":"a","url":"https://bucket.test/a","expiresAt":null,"version":1}"#)
        let clock = TestClock()
        let mirror = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api }, clock: { clock.now })
        _ = try await mirror.sync()
        _ = try await mirror.contentURL(fileId: "a")
        let file = dir.appendingPathComponent("drive.d1.json")
        #expect(FileManager.default.fileExists(atPath: file.path))

        // Refused three times running, over ten minutes, with no page between.
        stub.server.refuseDelta(404)
        for _ in 0..<2 {
            #expect(isRefusal(await failure(of: mirror)))
            clock.advance(5 * 60)
        }
        #expect(await mirror.isGone == false)
        #expect(isGone(await failure(of: mirror)))
        #expect(await mirror.isGone)
        #expect(await mirror.isWithheld == false, "forgotten, not withheld")
        let gone = await mirror.index
        #expect(gone.fileCount == 0 && gone.entry(at: "X") == nil, "no longer listed")
        #expect(await mirror.isAuthoritative == false, "the copies are the app's call, not this index's")
        #expect(!FileManager.default.fileExists(atPath: file.path), "nor kept on disk")
        #expect(await mirror.lastError == OnyxError.driveGone.localizedDescription)
        _ = try? await mirror.contentURL(fileId: "a")
        #expect(stub.server.requests(to: "/api/space/files/a").count == 2, "its links are forgotten too")

        // Given back: fetched again from the start.
        stub.server.refuseDelta(nil)
        #expect(try await mirror.sync().updated.contains("a"))
        #expect(await mirror.isGone == false)
    }

    @Test func onlyTheFeedsOwnNoAccessMeansGone() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png")], cursor: 7))
        let mirror = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()

        // A proxy's missing page, or a server without the route: a hiccup.
        stub.server.refuseDelta(404, body: "<html>Not Found</html>")
        do {
            _ = try await mirror.sync()
            Issue.record("a 404 synced")
        } catch let OnyxError.http(status, message) {
            #expect(status == 404 && message == nil)
        } catch {
            Issue.record("not the 404 itself: \(error)")
        }
        stub.server.refuseDelta(503, body: #"{"error":"Changes could not be read right now."}"#)
        await #expect(throws: OnyxError.self) { try await mirror.sync() }
        #expect(await mirror.index.entry(at: "a.png") != nil)
        #expect(await mirror.isGone == false)
        #expect(await mirror.isWithheld == false)

        #expect(DriveMirror.meansGone(OnyxError.http(status: 404, message: "No access"), scope: .drive(id: "x")))
        #expect(!DriveMirror.meansGone(OnyxError.http(status: 404, message: "No access"), scope: .library))
        #expect(!DriveMirror.meansGone(OnyxError.http(status: 403, message: "Forbidden"), scope: .drive(id: "x")))
        #expect(!DriveMirror.meansGone(URLError(.notConnectedToInternet), scope: .drive(id: "x")))
    }

    @Test func aRefusedDriveIsWithheldNotForgotten() async throws {
        // The server gives the same "no access" when a query of its own
        // fails. Nothing is listed while it says so, but nothing is deleted
        // until it has said so for long enough: the tree stays, here and on
        // disk, and so do the offline copies.
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png", in: "X", size: 0)], cursor: 7))
        let clock = TestClock()
        let mirror = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api }, clock: { clock.now })
        _ = try await mirror.sync()
        let file = dir.appendingPathComponent("drive.d1.json")
        let pins = try PinStore(directory: dir.appendingPathComponent("Pinned"))
        await pins.pin(PinRule(scope: "drive.d1", target: .folder(path: "")))
        let downloads = PinStoreTests.FakeDownloads()
        #expect(await pins.reconcile(scope: "drive.d1", index: await mirror.index,
                                     download: downloads.download).downloaded == 1)

        // Refused on every sync for minutes, but not yet ten.
        stub.server.refuseDelta(404)
        for _ in 0..<5 {
            #expect(isRefusal(await failure(of: mirror)))
            clock.advance(60)
        }
        #expect(await mirror.isWithheld)
        #expect(await mirror.isGone == false)
        let withheld = await mirror.index
        #expect(withheld.entry(at: "X") == nil && withheld.entry(at: "X/a.png") == nil, "nothing listed")
        #expect(!withheld.isAuthoritative)
        #expect(FileManager.default.fileExists(atPath: file.path), "but kept on disk")
        let pass = await pins.reconcile(scope: "drive.d1", index: withheld, download: downloads.download)
        #expect(pass.removed == 0)
        #expect(await pins.localCopy(scope: "drive.d1", fileId: "a", etag: nil) != nil)

        // The server answers again: the drive is back as it was.
        stub.server.refuseDelta(nil)
        stub.server.page(at: 7, page([], cursor: 7))
        #expect(try await mirror.sync().isEmpty)
        #expect(await mirror.isWithheld == false)
        #expect(await mirror.index.entry(at: "X/a.png")?.fileId == "a")
        #expect(await mirror.isAuthoritative)

        // And the count starts over: the refusals before that page do not
        // add to these.
        stub.server.refuseDelta(404)
        clock.advance(60 * 60)
        #expect(isRefusal(await failure(of: mirror)))
        clock.advance(20 * 60)
        #expect(isRefusal(await failure(of: mirror)), "two refusals, however far apart, are not enough")
        #expect(isGone(await failure(of: mirror)))
        #expect(!FileManager.default.fileExists(atPath: file.path))
    }

    @Test func aSaveThatFailedIsOwedUntilOneSucceeds() async throws {
        // The disk is full as a pass writes a change down. A later pass that
        // only moves the cursor must not write a cursor file extending the
        // replica on disk, which lacks the change: after a relaunch, the
        // change would never come.
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png")], cursor: 10))
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()
        let fm = FileManager.default
        let file = dir.appendingPathComponent("library.json")
        let progress = dir.appendingPathComponent("library.cursor.json")
        let aside = dir.appendingPathComponent("aside.json")

        // The replica cannot be written: a folder stands where it goes.
        try fm.moveItem(at: file, to: aside)
        try fm.createDirectory(at: file, withIntermediateDirectories: true)
        try Data().write(to: file.appendingPathComponent("in-the-way"))
        stub.server.page(at: 10, page([item("b", "b.png")], cursor: 20))
        #expect(try await mirror.sync().updated == ["b"])
        #expect(await mirror.lastError?.hasPrefix("Could not save") == true)

        // Only the cursor moves now; the whole replica is still owed.
        stub.server.page(at: 20, page([], deleted: ["elsewhere"], cursor: 30))
        #expect(try await mirror.sync().isEmpty)
        #expect(await mirror.lastError?.hasPrefix("Could not save") == true, "still owed")
        #expect(!fm.fileExists(atPath: progress.path), "no cursor file past what is on disk")

        // What a relaunch would find now: the replica from before b, at its
        // own cursor, so b is fetched again.
        try fm.removeItem(at: file)
        try fm.moveItem(at: aside, to: file)
        let relaunched = DriveMirror(scope: .library, directory: dir, server: server,
                                     account: "me@example.com", api: { stub.api })
        #expect(await relaunched.index.entry(at: "b.png") == nil)
        let before = try JSONDecoder().decode(DriveMirror.Stored.self, from: Data(contentsOf: file))
        #expect(before.replica.cursor == 10)

        // With the way clear, the next pass writes it all, with nothing new.
        stub.server.page(at: 30, page([], cursor: 30))
        #expect(try await mirror.sync().isEmpty)
        #expect(await mirror.lastError == nil)
        let after = try JSONDecoder().decode(DriveMirror.Stored.self, from: Data(contentsOf: file))
        #expect(after.replica.cursor == 30 && after.replica.files.keys.sorted() == ["a", "b"])
        let again = DriveMirror(scope: .library, directory: dir, server: server,
                                account: "me@example.com", api: { stub.api })
        #expect(await again.index.entry(at: "b.png")?.fileId == "b")
    }

    @Test func aPassThatOnlyMovesTheCursorWritesOnlyTheCursor() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png")], cursor: 10))
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()
        let file = dir.appendingPathComponent("library.json")
        let progress = dir.appendingPathComponent("library.cursor.json")
        let written = try Data(contentsOf: file)

        // Changes in other drives: bare ids this replica never had.
        stub.server.page(at: 10, page([], deleted: ["elsewhere"], cursor: 20))
        #expect(try await mirror.sync().isEmpty)
        #expect(try Data(contentsOf: file) == written, "the replica is not rewritten")
        #expect(FileManager.default.fileExists(atPath: progress.path))

        // A relaunch goes on from the newer cursor.
        let reopened = DriveMirror(scope: .library, directory: dir, server: server,
                                   account: "me@example.com", api: { stub.api })
        stub.server.page(at: 20, page([item("b", "b.png")], cursor: 30))
        #expect(try await reopened.sync().updated == ["b"])
        let asked = stub.server.requests(to: "/api/files/delta").last.flatMap {
            URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "cursor" }?.value
        }
        #expect(asked == "20")

        // A real change rewrites the replica, cursor and all, and the cursor
        // file goes with the replica it extended.
        let stored = try JSONDecoder().decode(DriveMirror.Stored.self, from: Data(contentsOf: file))
        #expect(stored.replica.cursor == 30 && stored.replica.files.count == 2)
        #expect(!FileManager.default.fileExists(atPath: progress.path))

        // A cursor file naming another replica is not applied to this one.
        let stale = DriveMirror.Progress(generation: "not-this-one", cursor: 99)
        try JSONEncoder().encode(stale).write(to: progress)
        let again = DriveMirror(scope: .library, directory: dir, server: server,
                                account: "me@example.com", api: { stub.api })
        stub.server.page(at: 30, page([], cursor: 30))
        _ = try await again.sync()
        let last = stub.server.requests(to: "/api/files/delta").last.flatMap {
            URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "cursor" }?.value
        }
        #expect(last == "30")
    }

    /// A drive's folders come with every pass (`folders=1`), and on a quiet
    /// pass they were most of what came. The mirror sends back the tag the
    /// list came with; while the list is the same the server leaves it out,
    /// and the mirror goes on with the one it has — kept on disk with its
    /// tag, so a relaunch sends it too.
    @Test func anUnchangedFolderListIsNotSentAgain() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png")], cursor: 10, folders: ["Empty"], foldersTag: "t1"))
        let mirror = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()
        #expect(stub.server.lastDelta("foldersTag") == nil, "nothing held yet: the list is asked for whole")
        #expect(stub.server.lastDelta("folders") == "1")
        #expect(await mirror.index.entry(at: "Empty")?.isFolder == true)

        // The same folders: the tag goes back, the list does not come, and
        // the empty folder is still there.
        stub.server.page(at: 10, page([], cursor: 10, folders: ["Empty"], foldersTag: "t1"))
        #expect(try await mirror.sync().isEmpty)
        #expect(stub.server.lastDelta("foldersTag") == "t1")
        #expect(stub.server.foldersLeftOut == 1)
        #expect(await mirror.index.entry(at: "Empty")?.isFolder == true)

        // A folder made on the web: the list moved on, and comes whole.
        stub.server.page(at: 10, page([], cursor: 10, folders: ["Empty", "New"], foldersTag: "t2"))
        #expect(try await mirror.sync().updated == ["folder:New"])
        #expect(stub.server.lastDelta("foldersTag") == "t1")
        #expect(stub.server.foldersLeftOut == 1)

        // Kept with the replica: a relaunch sends the tag it has, and keeps
        // the list it read back.
        let reopened = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                   account: "me@example.com", api: { stub.api })
        #expect(try await reopened.sync().isEmpty)
        #expect(stub.server.lastDelta("foldersTag") == "t2")
        #expect(stub.server.foldersLeftOut == 2)
        #expect(await reopened.index.entry(at: "New")?.isFolder == true)
    }

    /// A fetch from the start — the access changed — holds no list yet, so
    /// it asks for the list whole, whatever tag the tree still shown has.
    @Test func aFetchFromTheStartAsksForTheFoldersWhole() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png")], cursor: 10, scope: "s1", folders: ["Empty"], foldersTag: "t1"))
        let mirror = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()

        // Joined another drive's worth of access: the scope moves, and the
        // drive is fetched again beside the tree shown.
        stub.server.page(at: 10, page([], cursor: 10, scope: "s2", folders: ["Empty"], foldersTag: "t1"))
        stub.server.page(at: 0, page([item("a", "a.png")], cursor: 12, scope: "s2", folders: ["Empty"], foldersTag: "t1"))
        _ = try await mirror.sync()
        let fromTheStart = stub.server.requests(to: "/api/files/delta").last { url in
            URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.contains(URLQueryItem(name: "cursor", value: "0")) == true
        }
        let query = fromTheStart.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems } ?? []
        #expect(!query.contains { $0.name == "foldersTag" }, "a fresh replica has no list to keep")
        #expect(await mirror.index.entry(at: "Empty")?.isFolder == true)
        #expect(await mirror.isAuthoritative)
    }

    @Test func overlappingSyncsShareOnePass() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png")], cursor: 5))
        stub.server.slow(0.3)
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        async let first = mirror.sync()
        async let second = mirror.sync()
        let (one, two) = try await (first, second)
        #expect(one == two && one.updated == ["a"])
        #expect(stub.server.requests(to: "/api/files/delta").count == 1)
    }

    /// After a write the mirror needs a pass begun after it: one under way
    /// may have asked the server before the write, and Finder's next listing,
    /// read from it, undid the rename just made. A plain sync joins that pass;
    /// syncAfterWrite waits it out and runs one more.
    @Test func aSyncAfterAWriteIsAPassBegunAfterIt() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "take.mov")], cursor: 5))
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()
        stub.server.page(at: 5, page([], cursor: 5))
        stub.server.slow(0.3)
        let tick = Task { try await mirror.sync() }
        try await until { stub.server.requests(to: "/api/files/delta").count == 2 }
        // Renamed on the server now, after the tick's pass asked.
        stub.server.page(at: 5, page([item("a", "final.mov", version: 2)], cursor: 6))
        stub.server.page(at: 6, page([], cursor: 6))
        let joined = Task { try await mirror.sync() }
        let after = try await mirror.syncAfterWrite()
        #expect(try await joined.value.isEmpty, "a plain sync joined the pass under way")
        #expect(try await tick.value.isEmpty)
        #expect(after.updated == ["a"])
        #expect(await mirror.index.entry(at: "final.mov")?.fileId == "a")
        #expect(stub.server.requests(to: "/api/files/delta").count == 3)
    }

    /// A burst of writes, each asking for a pass after it — a Finder copy
    /// making twenty folders while a pass is under way — share one more, not
    /// one each. One asked for while that one is under way gets another.
    @Test func writesInABurstShareOnePassMore() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png")], cursor: 5))
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()
        stub.server.page(at: 5, page([], cursor: 5))
        stub.server.slow(0.2)
        let asked = { stub.server.requests(to: "/api/files/delta").count }
        let tick = Task { try await mirror.sync() }
        try await until { asked() == 2 }
        let writes = (0..<20).map { _ in Task { try await mirror.syncAfterWrite() } }
        for write in writes { _ = try await write.value }
        _ = try await tick.value
        #expect(asked() == 3, "the pass under way, then one for all twenty")

        let first = Task { try await mirror.syncAfterWrite() }
        try await until { asked() == 4 }
        _ = try await mirror.syncAfterWrite()
        _ = try await first.value
        #expect(asked() == 5)
    }

    /// The writer's rename, made while a sync was under way, is in the mirror
    /// by the time the writer answers — so the bridge's next listing, read
    /// from the mirror, has the new name. Joined to that sync, it had the old.
    @Test func aRenameIsInTheMirrorOnceTheWriterAnswers() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "take.mov")], cursor: 5))
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()
        stub.server.page(at: 5, page([], cursor: 5))
        let feed = stub.server
        let routes = RenamingRoutes { id, name in
            // The server's rename, in its feed from the next cursor.
            feed.page(at: 5, page([item(id, name, version: 2)], cursor: 6))
            feed.page(at: 6, page([], cursor: 6))
        }
        let tree = MirrorTree(mirror: mirror, refresh: { _ = try? await mirror.syncAfterWrite() })
        let writer = DriveWriter(scope: "library", filespaceId: nil, api: routes, tree: tree,
                                 uploads: try UploadQueue(directory: scratch(), transport: FakeServer(), settle: 0))
        stub.server.slow(0.3)
        let tick = Task { try await mirror.sync() }
        try await until { stub.server.requests(to: "/api/files/delta").count == 2 }
        try await writer.rename(from: "/take.mov", to: "/final.mov", replace: false)
        #expect(await tree.item(at: "/final.mov") == .file(id: "a"))
        #expect(await tree.item(at: "/take.mov") == nil)
        _ = try await tick.value
    }

    @Test func aFailedPassKeepsItsProgressAndReportsItLater() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        // Page two is missing: the stub answers 500.
        stub.server.page(at: 0, page([item("a", "a.png")], cursor: 10, done: false))
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        await #expect(throws: OnyxError.self) { try await mirror.sync() }
        #expect(await mirror.lastError == "no page")
        #expect(await mirror.lastSynced == nil)
        #expect(await mirror.index.entry(at: "a.png") != nil, "what was applied is shown")

        stub.server.page(at: 10, page([item("b", "b.png")], cursor: 20))
        let diff = try await mirror.sync()
        #expect(Set(diff.updated) == ["a", "b"], "the failed pass's changes are still owed")
        #expect(await mirror.lastError == nil)
        let cursors = stub.server.requests(to: "/api/files/delta").map {
            URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "cursor" }?.value
        }
        #expect(cursors == ["0", "10", "10"], "it resumes where it stopped")
    }

    @Test func aPageThatGoesNowhereEndsThePass() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([], cursor: 0, done: false))
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        #expect(try await mirror.sync().isEmpty)
        #expect(stub.server.requests(to: "/api/files/delta").count == 1)
    }

    @Test func contentLinksAreReusedUntilCloseToExpiry() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("f1", "1.png"), item("f2", "2.png"), item("f3", "3.png")], cursor: 5))
        let inAnHour = Int64(Date().addingTimeInterval(3600).timeIntervalSince1970 * 1000)
        let inFiveMinutes = Int64(Date().addingTimeInterval(300).timeIntervalSince1970 * 1000)
        stub.server.link("f1", json: #"{"id":"f1","url":"https://bucket.test/f1?sig=1","expiresAt":\#(inAnHour)}"#)
        stub.server.link("f2", json: #"{"id":"f2","url":"https://bucket.test/f2?sig=2","expiresAt":\#(inFiveMinutes)}"#)
        stub.server.link("f3", json: #"{"id":"f3","url":"https://bucket.test/f3?sig=3","expiresAt":null}"#)
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()
        let count = { (id: String) in stub.server.requests(to: "/api/space/files/\(id)").count }

        #expect(try await mirror.contentURL(fileId: "f1").absoluteString == "https://bucket.test/f1?sig=1")
        _ = try await mirror.contentURL(fileId: "f1")
        #expect(count("f1") == 1, "an hour left: reused")

        await mirror.forgetContentURL(fileId: "f1")
        _ = try await mirror.contentURL(fileId: "f1")
        #expect(count("f1") == 2, "forgotten: fetched again")

        _ = try await mirror.contentURL(fileId: "f2")
        _ = try await mirror.contentURL(fileId: "f2")
        #expect(count("f2") == 2, "under ten minutes left: used once, never reused")

        _ = try await mirror.contentURL(fileId: "f3")
        _ = try await mirror.contentURL(fileId: "f3")
        #expect(count("f3") == 1, "no expiry given: reused")

        await #expect(throws: OnyxError.self) { try await mirror.contentURL(fileId: "missing") }
        await #expect(throws: OnyxError.self) { try await mirror.contentURL(fileId: "missing") }
        #expect(count("missing") == 2, "a failure is not kept")
    }

    @Test func aLinkIsDroppedWhenItsFileMoves() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("f1", "a.mov", in: "Shots", version: 1)], cursor: 5))
        stub.server.link("f1", json: #"{"id":"f1","url":"https://bucket.test/Shots/a.mov","expiresAt":null,"version":1}"#)
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()
        let count = { stub.server.requests(to: "/api/space/files/f1").count }
        _ = try await mirror.contentURL(fileId: "f1")
        _ = try await mirror.contentURL(fileId: "f1")
        #expect(count() == 1)

        // Renamed on the web: the object moved to a new key.
        stub.server.page(at: 5, page([item("f1", "b.mov", in: "Shots", version: 2)], cursor: 6))
        stub.server.link("f1", json: #"{"id":"f1","url":"https://bucket.test/Shots/b.mov","expiresAt":null,"version":2}"#)
        _ = try await mirror.sync()
        #expect(try await mirror.contentURL(fileId: "f1").absoluteString == "https://bucket.test/Shots/b.mov")
        #expect(count() == 2)
        _ = try await mirror.contentURL(fileId: "f1")
        #expect(count() == 2, "the new link is reused")
    }

    @Test func aLinkSignedBeforeTheFileMovedIsNotReused() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("f1", "a.mov", version: 3)], cursor: 5))
        // The server signed version 2: served, but not kept.
        stub.server.link("f1", json: #"{"id":"f1","url":"https://bucket.test/old","expiresAt":null,"version":2}"#)
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()
        _ = try await mirror.contentURL(fileId: "f1")
        _ = try await mirror.contentURL(fileId: "f1")
        #expect(stub.server.requests(to: "/api/space/files/f1").count == 2)
    }

    @Test func aFetchThatRacedAMoveIsNotKept() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("f1", "a.mov", version: 1)], cursor: 5))
        // No version from the server: the one asked for is assumed.
        stub.server.link("f1", json: #"{"id":"f1","url":"https://bucket.test/a.mov","expiresAt":null}"#)
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()

        stub.server.slowLinks(0.4)
        let reading = Task { try await mirror.contentURL(fileId: "f1") }
        try await Task.sleep(nanoseconds: 100_000_000)
        stub.server.page(at: 5, page([item("f1", "b.mov", version: 2)], cursor: 6))
        let started = Date()
        _ = try await mirror.sync()
        #expect(Date().timeIntervalSince(started) < 0.25, "the move landed while the link was in flight")
        _ = try await reading.value
        stub.server.slowLinks(0)

        _ = try await mirror.contentURL(fileId: "f1")
        #expect(stub.server.requests(to: "/api/space/files/f1").count == 2, "fetched again, not the raced one")
    }

    @Test func aScopeChangeForgetsEveryLink() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("f1", "a.png")], cursor: 5, scope: "s1"))
        stub.server.link("f1", json: #"{"id":"f1","url":"https://bucket.test/f1","expiresAt":null,"version":1}"#)
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()
        _ = try await mirror.contentURL(fileId: "f1")

        // The new scope's fetch is still going: the old tree answers, but no
        // link fetched under the old access is used again.
        stub.server.page(at: 5, page([], cursor: 6, scope: "s2"))
        stub.server.page(at: 0, page([item("f1", "a.png")], cursor: 6, done: false, scope: "s2"))
        await #expect(throws: OnyxError.self) { try await mirror.sync() }
        _ = try await mirror.contentURL(fileId: "f1")
        #expect(stub.server.requests(to: "/api/space/files/f1").count == 2)
    }

    @Test func theLinkCacheIsBounded() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let ids = (0..<20).map { "f\($0)" }
        stub.server.page(at: 0, page(ids.map { item($0, "\($0).png") }, cursor: 5))
        for id in ids { stub.server.link(id, json: #"{"id":"\#(id)","url":"https://bucket.test/\#(id)","expiresAt":null}"#) }
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api }, linkLimit: 8)
        _ = try await mirror.sync()
        for id in ids {
            _ = try await mirror.contentURL(fileId: id)
            #expect(await mirror.linkCount <= 8)
        }
        // The newest are the ones kept.
        _ = try await mirror.contentURL(fileId: "f19")
        #expect(stub.server.requests(to: "/api/space/files/f19").count == 1)
        _ = try await mirror.contentURL(fileId: "f0")
        #expect(stub.server.requests(to: "/api/space/files/f0").count == 2)
    }

    @Test func concurrentReadsOfOneFileShareOneFetch() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.link("f1", json: #"{"id":"f1","url":"https://bucket.test/f1","expiresAt":null}"#)
        stub.server.slow(0.3)
        let mirror = DriveMirror(scope: .library, directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        async let a = mirror.contentURL(fileId: "f1")
        async let b = mirror.contentURL(fileId: "f1")
        async let c = mirror.contentURL(fileId: "f1")
        let urls = try await [a, b, c]
        #expect(Set(urls).count == 1)
        #expect(stub.server.requests(to: "/api/space/files/f1").count == 1)
    }

    // MARK: - What the onyxfs bridge follows

    @Test func theRevisionMovesWhenWhatIsShownChangesAndOnlyThen() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png")], cursor: 10))
        let mirror = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        #expect(await mirror.revision == 0)

        // A long-poll waiting when the pass comes is woken by it.
        let started = ContinuousClock.now
        let waiter = Task { await mirror.waitForChange(after: 0, timeout: .seconds(20)) }
        try await Task.sleep(for: .milliseconds(50))
        _ = try await mirror.sync()
        await waiter.value
        #expect(ContinuousClock.now - started < .seconds(10), "woken, not timed out")
        #expect(await mirror.revision == 1)
        let snapshot = await mirror.snapshot
        #expect(snapshot.revision == 1 && snapshot.index.entry(at: "a.png")?.fileId == "a")

        // A pass that brings nothing new moves nothing.
        stub.server.page(at: 10, page([], cursor: 10))
        _ = try await mirror.sync()
        #expect(await mirror.revision == 1)

        // Withheld, the drive shows nothing: that is a change. Shown again, another.
        stub.server.refuseDelta(404)
        #expect(isRefusal(await failure(of: mirror)))
        #expect(await mirror.revision == 2)
        #expect(await mirror.index.fileCount == 0)
        #expect(isRefusal(await failure(of: mirror)))
        #expect(await mirror.revision == 2, "still withheld, still nothing shown")
        stub.server.refuseDelta(nil)
        _ = try await mirror.sync()
        #expect(await mirror.revision == 3)
        #expect(await mirror.index.fileCount == 1)
    }

    @Test func aWaitEndsOnAChangeOnItsTimeOrWhenCancelled() async throws {
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let mirror = DriveMirror(scope: .library, directory: dir, server: server, account: "a@b.c",
                                 api: { OnyxAPI() })
        var started = ContinuousClock.now
        await mirror.waitForChange(after: 0, timeout: .milliseconds(200))
        #expect(ContinuousClock.now - started >= .milliseconds(200), "nothing changed: the whole wait")

        started = ContinuousClock.now
        let waiter = Task { await mirror.waitForChange(after: 0, timeout: .seconds(20)) }
        try await Task.sleep(for: .milliseconds(50))
        await mirror.applyForTesting(changed: [item("a", "a.png")])
        await waiter.value
        #expect(ContinuousClock.now - started < .seconds(10))
        #expect(await mirror.revision == 1)

        // Already past what the caller saw: at once.
        started = ContinuousClock.now
        await mirror.waitForChange(after: 0, timeout: .seconds(20))
        #expect(ContinuousClock.now - started < .seconds(5))

        // Cancelled: at once too.
        started = ContinuousClock.now
        let cancelled = Task { await mirror.waitForChange(after: 1, timeout: .seconds(20)) }
        try await Task.sleep(for: .milliseconds(50))
        cancelled.cancel()
        await cancelled.value
        #expect(ContinuousClock.now - started < .seconds(10))

        // The same file again changes nothing, so moves nothing.
        await mirror.applyForTesting(changed: [item("a", "a.png")])
        #expect(await mirror.revision == 1)
    }

    @Test func aLinkForTheExtensionHasAQuarterOfAnHourLeft() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.png")], cursor: 10))
        let mirror = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()
        func millis(in seconds: TimeInterval) -> Int64 { Int64((Date().timeIntervalSince1970 + seconds) * 1000) }

        let soon = millis(in: 12 * 60)
        stub.server.link("a", json: #"{"id":"a","url":"https://s3.test/a?sig=1","expiresAt":\#(soon),"version":1}"#)
        #expect(try await mirror.contentURL(fileId: "a").absoluteString == "https://s3.test/a?sig=1")
        let later = millis(in: 6 * 3600)
        stub.server.link("a", json: #"{"id":"a","url":"https://s3.test/a?sig=2","expiresAt":\#(later),"version":1}"#)
        // Twelve minutes left: enough for rclone's next read, not for the extension.
        #expect(try await mirror.contentURL(fileId: "a").absoluteString == "https://s3.test/a?sig=1")
        let link = try await mirror.contentLink(fileId: "a")
        #expect(link.url.absoluteString == "https://s3.test/a?sig=2")
        #expect(abs(link.expiresAt.timeIntervalSince1970 - Double(later) / 1000) < 0.01)
        // The new one is kept, for both.
        #expect(try await mirror.contentURL(fileId: "a").absoluteString == "https://s3.test/a?sig=2")
        #expect(try await mirror.contentLink(fileId: "a").url.absoluteString == "https://s3.test/a?sig=2")
        #expect(stub.server.requests(to: "/api/space/files/a").count == 2)
    }
}

// MARK: - Files' pictures

/// What the thumbnail worker reads from a mirror: which files have a
/// thumbnail. A thumbnail made later is news for the worker and nothing
/// else — Finder's tree, the long-polls and the disk are left alone.
struct DriveMirrorPreviewTests {
    let server = URL(string: "https://www.onyxfs.io")!

    private func pictured(_ file: FileItem) -> FileItem {
        var file = file
        file.thumbnailKey = "_thumbs/0f8fad5b-d9cb-469f-a165-70867728950e.webp"
        file.thumbSizes = ["sm", "xs"]
        return file
    }

    @Test func aThumbnailMadeLaterIsReportedButRebuildsNothing() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        stub.server.page(at: 0, page([item("a", "a.mov", mime: "video/quicktime")], cursor: 10))
        let mirror = DriveMirror(scope: .drive(id: "d1"), directory: dir, server: server,
                                 account: "me@example.com", api: { stub.api })
        _ = try await mirror.sync()
        #expect(await mirror.files(where: ThumbnailCandidate.lacksPreviews).map(\.id) == ["a"])
        let revision = await mirror.revision

        stub.server.page(at: 10, page([pictured(item("a", "a.mov", mime: "video/quicktime"))], cursor: 11))
        let diff = try await mirror.sync()
        #expect(diff.isEmpty && diff.previews == ["a"])
        #expect(await mirror.revision == revision, "nothing Finder shows changed")
        #expect(await mirror.files(where: ThumbnailCandidate.lacksPreviews).isEmpty)
        #expect(await mirror.files(among: ["a", "gone"], where: { _ in true }).map(\.previews) == [[.thumbnail, .sizes]])
    }

    @Test func picturesAloneAreWrittenLazilyAndNeverPastTheCursor() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let clock = TestClock()
        stub.server.page(at: 0, page([item("a", "a.mov")], cursor: 10))
        let mirror = DriveMirror(scope: .library, directory: dir, server: server, account: "me@example.com",
                                 api: { stub.api }, clock: { clock.now })
        _ = try await mirror.sync()
        let file = dir.appendingPathComponent("library.json")
        let progress = dir.appendingPathComponent("library.cursor.json")
        let written = try Data(contentsOf: file)

        // A thumbnail made, then a pass that only moves the cursor.
        stub.server.page(at: 10, page([pictured(item("a", "a.mov"))], cursor: 11))
        stub.server.page(at: 11, page([], deleted: ["elsewhere"], cursor: 12))
        _ = try await mirror.sync()
        _ = try await mirror.sync()
        #expect(try Data(contentsOf: file) == written, "the whole drive is not rewritten for one picture")
        #expect(!FileManager.default.fileExists(atPath: progress.path), "nor the cursor moved past what the disk lacks")
        let relaunched = DriveMirror(scope: .library, directory: dir, server: server, account: "me@example.com",
                                     api: { stub.api })
        #expect(await relaunched.files(among: ["a"], where: { _ in true }).first?.previews == [],
                "a relaunch now fetches the change again, from cursor 10")

        // Minutes on, the next pass writes it all.
        clock.advance(DriveMirror.previewSaveInterval + 1)
        stub.server.page(at: 12, page([], cursor: 12))
        _ = try await mirror.sync()
        let stored = try JSONDecoder().decode(DriveMirror.Stored.self, from: Data(contentsOf: file))
        #expect(stored.replica.cursor == 12 && stored.replica.file(id: "a")?.previews == [.thumbnail, .sizes])
    }

    @Test func aReplicaSavedBeforePicturesWereKeptIsFetchedAgainOnce() async throws {
        let stub = try MirrorStubbedAPI()
        defer { stub.tearDown() }
        let dir = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        var old = Replica()
        old.apply(changed: [item("a", "a.mov"), item("b", "b.mov")], deleted: [], folders: [], cursor: 10)
        old.scope = "s1"
        let stored = DriveMirror.Stored(identity: .init(server: server.absoluteString, account: "me@example.com"),
                                        replica: old, complete: true, generation: "g1")
        // As an older build wrote it: no `previews` on any file.
        var json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(stored)) as! [String: Any]
        var fields = json["replica"] as! [String: Any]
        var files = fields["files"] as! [String: [String: Any]]
        for id in files.keys { files[id]?["previews"] = nil }
        fields["files"] = files
        json["replica"] = fields
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try JSONSerialization.data(withJSONObject: json).write(to: dir.appendingPathComponent("drive.d1.json"))

        let mirror = await DriveMirror.open(scope: .drive(id: "d1"), directory: dir, server: server,
                                            account: "me@example.com", api: { stub.api })
        #expect(await mirror.index.fileCount == 2)
        #expect(await mirror.files(where: ThumbnailCandidate.lacksPreviews).isEmpty, "not known, so nothing is made")

        // Fetched from the start, beside the tree; b has its pictures.
        stub.server.page(at: 0, page([item("a", "a.mov"), pictured(item("b", "b.mov"))], cursor: 14, scope: "s1"))
        let diff = try await mirror.sync()
        #expect(Set(diff.updated).isSuperset(of: ["a", "b"]), "every file, for the worker to look at")
        #expect(await mirror.isAuthoritative)
        #expect(await mirror.files(where: ThumbnailCandidate.lacksPreviews).map(\.id) == ["a"])

        // Once: the next pass carries on from the new cursor.
        stub.server.page(at: 14, page([], cursor: 14, scope: "s1"))
        _ = try await mirror.sync()
        let cursors = stub.server.requests(to: "/api/files/delta").map {
            URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "cursor" }?.value
        }
        #expect(cursors == ["0", "14"])
    }
}
