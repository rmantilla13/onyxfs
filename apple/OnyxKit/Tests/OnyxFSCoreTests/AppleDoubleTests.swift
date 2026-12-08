import Foundation
import Testing
@testable import OnyxFSCore

private func scratch(_ name: String) -> URL {
    FileManager.default.temporaryDirectory
        .appendingPathComponent("onyxfs-tests-\(name)-\(UUID().uuidString)", isDirectory: true)
}

/// `._` files as the kernel wrote them: macOS 27, a FAT disk image (a volume
/// that keeps no attributes itself, as an older onyxfs was to the kernel),
/// after `xattr -w` on each item. Their non-zero bytes by offset;
/// every item also got the com.apple.provenance the kernel adds itself.
enum KernelWritten {
    static let provenance = Data([0x01, 0x02, 0x00, 0x11, 0xE5, 0xD6, 0x12, 0x7C, 0x89, 0x87, 0x4E])
    static let tags = Data(hex: """
        62706c6973743030a20102555265640a36544f6e7978080b110000000000000101000000000000000300000000000000
        000000000000000016
        """)
    static let quarantine = Data("0083;66f6a8b1;Safari;7C3B9F2E-1D4A-4F6B-9E8C-2A5D7B1C3E9F".utf8)
    static let fork = Data((0..<600).map { UInt8($0 * 7 % 251) })

    /// `._tagged.txt`: Finder info (TEXT, ttxt, a red label), tags, quarantine.
    static let tagged = sparse(size: 4096, [
        (0x0001, """
            051607000200004d6163204f53205820202020202020200002000000090000003200000eb00000000200000ee2000001
            1e5445585474747874000c
            """),
        (0x0054, "415454520000000000000ee2000000e80000007d"),
        (0x0077, """
            03000000e80000000b000015636f6d2e6170706c652e70726f76656e616e636500000000f300000039000024636f6d2e
            6170706c652e6d657461646174613a5f6b4d444974656d557365725461677300000000012c00000039000015636f6d2e
            6170706c652e71756172616e74696e650001020011e5d6127c89874e62706c6973743030a20102555265640a36544f6e
            7978080b1100000000000001010000000000000003
            """),
        (0x012B, """
            16303038333b36366636613862313b5361666172693b37433342394632452d314434412d344636422d394538432d3241
            35443742314333453946
            """),
        (0x0EE4, """
            010000000100000000000000001e54686973207265736f7572636520666f726b20696e74656e74696f6e616c6c79206c
            65667420626c616e6b202020
            """),
        (0x0FE4, "010000000100000000000000001e0000000000000000001c001effff"),
    ])

    /// `._forked.bin`: a resource fork of 600 bytes (the file grown to hold
    /// it), no Finder info, and when it was last opened.
    static let forked: Data = {
        var d = sparse(size: 4410, [
            (0x0001, """
                051607000200004d6163204f53205820202020202020200002000000090000003200000eb00000000200000ee2000002
                58
                """),
            (0x0054, "415454520000000000000ee2000000c000000013"),
            (0x0077, """
                02000000c00000000b000015636f6d2e6170706c652e70726f76656e616e636500000000cb0000000800001a636f6d2e
                6170706c652e6c61737475736564646174652350530000000001020011e5d6127c89874e6c61737475736564
                """),
        ])
        d.replaceSubrange(0x0EE2..<0x0EE2 + fork.count, with: fork)
        return d
    }()

    /// `._plain.txt`: an attribute of no bytes.
    static let plain = sparse(size: 4096, [
        (0x0001, """
            051607000200004d6163204f53205820202020202020200002000000090000003200000eb00000000200000ee2000001
            1e
            """),
        (0x0054, "415454520000000000000ee2000000b80000000b"),
        (0x0077, """
            02000000b80000000b000015636f6d2e6170706c652e70726f76656e616e636500000000c300000000000012636f6d2e
            6578616d706c652e656d7074790000000001020011e5d6127c89874e
            """),
        (0x0EE4, """
            010000000100000000000000001e54686973207265736f7572636520666f726b20696e74656e74696f6e616c6c79206c
            65667420626c616e6b202020
            """),
        (0x0FE4, "010000000100000000000000001e0000000000000000001c001effff"),
    ])

    /// `._.`, the root's: Finder's custom-icon flag.
    static let root = sparse(size: 4096, [
        (0x0001, """
            051607000200004d6163204f53205820202020202020200002000000090000003200000eb00000000200000ee2000001
            1e000000000000000004
            """),
        (0x0054, "415454520000000000000ee2000000980000000b"),
        (0x0077, "01000000980000000b000015636f6d2e6170706c652e70726f76656e616e63650001020011e5d6127c89874e"),
        (0x0EE4, """
            010000000100000000000000001e54686973207265736f7572636520666f726b20696e74656e74696f6e616c6c79206c
            65667420626c616e6b202020
            """),
        (0x0FE4, "010000000100000000000000001e0000000000000000001c001effff"),
    ])

    static func sparse(size: Int, _ runs: [(Int, String)]) -> Data {
        var d = Data(count: size)
        for (offset, hex) in runs {
            let bytes = Data(hex: hex)
            d.replaceSubrange(offset..<offset + bytes.count, with: bytes)
        }
        return d
    }
}

@Suite struct AppleDoubleTests {
    typealias Attribute = AppleDouble.Contents.Attribute

    @Test func readsWhatTheKernelWrote() throws {
        let tagged = try #require(AppleDouble.contents(of: KernelWritten.tagged))
        #expect(tagged.finderInfo == Data("TEXTttxt".utf8) + Data([0x00, 0x0C]) + Data(count: 22))
        #expect(tagged.resourceFork == nil, "the kernel's blank one is none")
        #expect(tagged.attributes == [Attribute(name: "com.apple.provenance", value: KernelWritten.provenance),
                                      Attribute(name: "com.apple.metadata:_kMDItemUserTags", value: KernelWritten.tags),
                                      Attribute(name: "com.apple.quarantine", value: KernelWritten.quarantine)])
        #expect(tagged.all.map(\.name) == ["com.apple.FinderInfo", "com.apple.provenance",
                                           "com.apple.metadata:_kMDItemUserTags", "com.apple.quarantine"])

        let forked = try #require(AppleDouble.contents(of: KernelWritten.forked))
        #expect(forked.finderInfo == nil, "only zeros is none")
        #expect(forked.resourceFork == KernelWritten.fork)
        #expect(forked.all == [Attribute(name: "com.apple.ResourceFork", value: KernelWritten.fork),
                               Attribute(name: "com.apple.provenance", value: KernelWritten.provenance),
                               Attribute(name: "com.apple.lastuseddate#PS", value: Data("lastused".utf8))])

        let plain = try #require(AppleDouble.contents(of: KernelWritten.plain))
        #expect(plain.attributes.last == Attribute(name: "com.example.empty", value: Data()))

        let root = try #require(AppleDouble.contents(of: KernelWritten.root))
        #expect(FinderInfo.flags(of: try #require(root.finderInfo)) == FinderInfo.hasCustomIcon)
    }

    @Test func whatIsNotOneIsNone() {
        var outOfRange = KernelWritten.tagged
        outOfRange.replaceSubrange(34..<38, with: Data([0, 0, 0x20, 0])) // the Finder info running past the end
        for junk in [Data(), Data("not an AppleDouble file".utf8), KernelWritten.tagged.prefix(40), outOfRange,
                     KernelWritten.tagged.prefix(0x100)] { // its entries running past the end
            #expect(AppleDouble.contents(of: junk) == nil)
        }
        // An attribute whose value, or whose entry, runs past the end: not
        // one either, rather than half one.
        var value = KernelWritten.tagged
        value.putBig(UInt32(0x1000), at: 0x78 + 4) // the first value's length
        #expect(AppleDouble.contents(of: value) == nil)
        for end in [0x78 + 8, 0x78 + 20] { // cut in the first entry, then in its name
            var cut = KernelWritten.tagged.prefix(end)
            cut.putBig(UInt32(end - 0x32), at: 34) // its Finder info to the end, as if whole
            cut.putBig(UInt32(end), at: 42)
            cut.putBig(UInt32(0), at: 46)
            #expect(AppleDouble.contents(of: cut) == nil)
        }
    }

    /// Entries that name more bytes, all told, than the file holds (the
    /// same bytes again and again) are not the kernel's: a `._` file from
    /// an archive can say anything, and it is read as a disk mounts.
    @Test func aFileThatNamesItsBytesTwiceIsNotOne() {
        let many = (0..<600).map { ("com.example.\($0)", Data(repeating: 1, count: 8)) }
        var twice = KernelAppleDouble.file(attributes: many)
        #expect(AppleDouble.contents(of: twice)?.attributes.count == 600)
        let lengths = many.map { (11 + $0.0.utf8.count + 1 + 3) & ~3 }
        let firstValue = 0x78 + lengths.reduce(0, +)
        var at = 0x78
        for length in lengths { // every entry names the same bytes, and more of them
            twice.putBig(UInt32(firstValue), at: at)
            twice.putBig(UInt32(4000), at: at + 4)
            at += length
        }
        #expect(firstValue + 4000 <= twice.count, "each one alone is within the file")
        #expect(AppleDouble.contents(of: twice) == nil)
    }

    @Test func finderInfoAndTheForkAreOnlyTheirOwnEntries() throws {
        let file = KernelAppleDouble.file(attributes: [("com.apple.FinderInfo", Data("not 32 bytes".utf8)),
                                                       ("com.apple.ResourceFork", Data("nor a fork".utf8)),
                                                       ("com.apple.provenance", KernelWritten.provenance)])
        let contents = try #require(AppleDouble.contents(of: file))
        #expect(contents.all == [AppleDouble.Contents.Attribute(name: "com.apple.provenance", value: KernelWritten.provenance)])
    }

    /// The files the attribute benchmark writes are the kernel's own.
    @Test func kernelAppleDoubleWritesWhatTheKernelWrites() {
        let p = KernelWritten.provenance
        let taggedInfo = Data("TEXTttxt".utf8) + Data([0x00, 0x0C]) + Data(count: 22)
        #expect(KernelAppleDouble.file(finderInfo: taggedInfo, attributes: [
            ("com.apple.provenance", p), ("com.apple.metadata:_kMDItemUserTags", KernelWritten.tags),
            ("com.apple.quarantine", KernelWritten.quarantine)]) == KernelWritten.tagged)
        #expect(KernelAppleDouble.file(attributes: [("com.apple.provenance", p), ("com.apple.lastuseddate#PS", Data("lastused".utf8))],
                                       resourceFork: KernelWritten.fork) == KernelWritten.forked)
        #expect(KernelAppleDouble.file(attributes: [("com.apple.provenance", p), ("com.example.empty", Data())]) == KernelWritten.plain)
        #expect(KernelAppleDouble.file(finderInfo: FinderInfo.setting(FinderInfo.hasCustomIcon, in: nil),
                                       attributes: [("com.apple.provenance", p)]) == KernelWritten.root)
    }

    @Test func aFinderFlagIsAddedToWhatIsThere() {
        let theirs = Data("TEXTttxt".utf8) + Data([0x40, 0x00]) + Data((0..<22).map(UInt8.init))
        let flagged = FinderInfo.setting(FinderInfo.hasCustomIcon, in: theirs)
        #expect(FinderInfo.flags(of: flagged) == 0x4400)
        var expected = theirs
        expected[8] = 0x44
        #expect(flagged == expected, "nothing else moves")
        #expect(FinderInfo.setting(FinderInfo.hasCustomIcon, in: flagged) == flagged)
        #expect(FinderInfo.setting(FinderInfo.hasCustomIcon, in: nil) == Data(count: 8) + Data([0x04, 0x00]) + Data(count: 22))
    }
}

/// A store an older onyxfs used: every attribute in a `._` file, kept as a
/// local file. Opened now, each is its item's attributes.
@Suite struct AppleDoubleAdoptionTests {
    /// `._` files made as an older onyxfs run meanwhile makes them: lines in
    /// the store's log.
    func place(_ files: [String: Data], in dir: URL) async throws {
        let older = try LocalStore(directory: dir)
        for (path, bytes) in files {
            try await older.createFile(path)
            _ = try await older.write(path, at: 0, bytes)
        }
    }

    @Test func theKernelsDoubleFilesBecomeTheItemsAttributes() async throws {
        let dir = scratch("adopt")
        defer { try? FileManager.default.removeItem(at: dir) }
        try await place(["/._.": KernelWritten.root, "/._Footage": KernelWritten.plain,
                         "/Footage/._tagged.txt": KernelWritten.tagged, "/Footage/._forked.bin": KernelWritten.forked,
                         "/Footage/.DS_Store": Data("view".utf8), "/Footage/._.DS_Store": KernelWritten.plain,
                         "/Notes/._readme": Data("mine, not macOS's".utf8)], in: dir)
        let blobs = try FileManager.default.contentsOfDirectory(atPath: dir.appendingPathComponent("blobs").path).count
        #expect(blobs == 7)

        let store = try LocalStore(directory: dir)
        #expect(await store.names(in: "/").isEmpty)
        #expect(await store.names(in: "/Footage") == [".DS_Store"])
        #expect(await store.names(in: "/Notes") == ["._readme"], "not AppleDouble: the person's own")
        #expect(try FileManager.default.contentsOfDirectory(atPath: dir.appendingPathComponent("blobs").path).count == 2)

        #expect(await store.attributeNames(of: "/Footage/tagged.txt") == [
            "com.apple.FinderInfo", "com.apple.metadata:_kMDItemUserTags", "com.apple.provenance", "com.apple.quarantine"])
        #expect(try await store.attribute("com.apple.metadata:_kMDItemUserTags", of: "/Footage/tagged.txt") == KernelWritten.tags)
        #expect(try await store.attribute("com.apple.quarantine", of: "/Footage/tagged.txt") == KernelWritten.quarantine)
        #expect(try await store.attribute("com.apple.ResourceFork", of: "/Footage/forked.bin") == KernelWritten.fork)
        #expect(try await store.attribute("com.example.empty", of: "/Footage") == Data())
        #expect(try await store.attribute("com.example.empty", of: "/Footage/.DS_Store") == Data())
        let root = try await store.attribute(FinderInfo.attribute, of: "/")
        #expect(FinderInfo.flags(of: root) == FinderInfo.hasCustomIcon)
        #expect(try await store.attribute("com.apple.provenance", of: "/") == KernelWritten.provenance)

        // Taken in once: the next mount finds nothing more to do.
        let index = dir.appendingPathComponent("index.json")
        let written = try index.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate
        try await Task.sleep(for: .milliseconds(20))
        _ = try LocalStore(directory: dir)
        #expect(try index.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate == written)
    }

    @Test func aFileTooLargeToBeOneIsLeftAlone() async throws {
        let dir = scratch("large")
        defer { try? FileManager.default.removeItem(at: dir) }
        var large = KernelWritten.tagged
        large.append(Data(count: 10 << 20)) // AppleDouble's first bytes, but past anything that could be taken in
        try await place(["/._take.mov": large], in: dir)
        let store = try LocalStore(directory: dir)
        #expect(await store.names(in: "/") == ["._take.mov"])
        #expect(await store.attributeNames(of: "/take.mov").isEmpty)
    }

    /// An index an older onyxfs wrote: every `._` file in it is looked at.
    /// With the index saying it was done (keepsAttributes), only those its
    /// log made — one compacted into index.json since is the store's own.
    @Test func anIndexFromBeforeHasEveryDoubleFileLookedAtOnce() async throws {
        for keeps in [false, true] {
            let dir = scratch("index-\(keeps)")
            defer { try? FileManager.default.removeItem(at: dir) }
            let blobs = dir.appendingPathComponent("blobs")
            try FileManager.default.createDirectory(at: blobs, withIntermediateDirectories: true)
            try KernelWritten.tagged.write(to: blobs.appendingPathComponent("A1"))
            let json = #"{"generation":"G1",\#(keeps ? #""keepsAttributes":true,"# : "")"files":{"/Footage/._tagged.txt":{"blob":"A1","directory":false,"modified":1700000000}},"attributes":{}}"#
            try Data(json.utf8).write(to: dir.appendingPathComponent(LocalStore.indexFile))

            let store = try LocalStore(directory: dir)
            #expect(await store.names(in: "/Footage") == (keeps ? ["._tagged.txt"] : []))
            #expect(await store.attributeNames(of: "/Footage/tagged.txt").count == (keeps ? 0 : 4))
            #expect(await store.disk.snapshots == (keeps ? 0 : 1))
        }
    }

    @Test func whatTheItemAlreadyHasIsNewer() async throws {
        let dir = scratch("newer")
        defer { try? FileManager.default.removeItem(at: dir) }
        let older = try LocalStore(directory: dir)
        try await older.setAttribute("com.apple.quarantine", of: "/tagged.txt", to: Data("since".utf8))
        try await place(["/._tagged.txt": KernelWritten.tagged], in: dir)

        let store = try LocalStore(directory: dir)
        #expect(try await store.attribute("com.apple.quarantine", of: "/tagged.txt") == Data("since".utf8))
        #expect(try await store.attribute("com.apple.metadata:_kMDItemUserTags", of: "/tagged.txt") == KernelWritten.tags)
    }
}

/// An AppleDouble file as xnu lays one out (vfs_xattr.c): Finder info with
/// the attribute header and entries after it, their values after those, and
/// the resource fork at 0xEE2 (the kernel's blank one when there is none),
/// the file 4 KiB or as long as the fork makes it. Big-endian.
enum KernelAppleDouble {
    static func file(finderInfo: Data = Data(count: 32), attributes: [(String, Data)], resourceFork: Data? = nil) -> Data {
        let entriesAt = 0x78
        let entryLengths = attributes.map { (11 + $0.0.utf8.count + 1 + 3) & ~3 }
        let valuesAt = entriesAt + entryLengths.reduce(0, +)
        let values = attributes.reduce(Data()) { $0 + $1.1 }
        let fork = resourceFork ?? blankFork
        let forkAt = max(0xEE2, valuesAt + values.count)
        var d = Data(count: forkAt + fork.count)
        d.putBig(UInt32(0x0005_1607), at: 0)
        d.putBig(UInt32(0x0002_0000), at: 4)
        d.replaceSubrange(8..<24, with: Data("Mac OS X        ".utf8))
        d.putBig(UInt16(2), at: 24)
        d.putBig(UInt32(9), at: 26)
        d.putBig(UInt32(0x32), at: 30)
        d.putBig(UInt32(forkAt - 0x32), at: 34)
        d.putBig(UInt32(2), at: 38)
        d.putBig(UInt32(forkAt), at: 42)
        d.putBig(UInt32(fork.count), at: 46)
        d.replaceSubrange(0x32..<0x52, with: finderInfo.prefix(32))
        d.replaceSubrange(0x54..<0x58, with: Data("ATTR".utf8))
        d.putBig(UInt32(forkAt), at: 0x5C)
        d.putBig(UInt32(valuesAt), at: 0x60)
        d.putBig(UInt32(values.count), at: 0x64)
        d.putBig(UInt16(attributes.count), at: 0x76)
        var entryAt = entriesAt, valueAt = valuesAt
        for ((name, value), length) in zip(attributes, entryLengths) {
            d.putBig(UInt32(valueAt), at: entryAt)
            d.putBig(UInt32(value.count), at: entryAt + 4)
            d[entryAt + 10] = UInt8(name.utf8.count + 1)
            d.replaceSubrange(entryAt + 11..<entryAt + 11 + name.utf8.count, with: Data(name.utf8))
            d.replaceSubrange(valueAt..<valueAt + value.count, with: value)
            entryAt += length
            valueAt += value.count
        }
        d.replaceSubrange(forkAt..<forkAt + fork.count, with: fork)
        return d
    }

    /// The resource fork the kernel writes into every new `._` file: a
    /// header and an empty map, "This resource fork intentionally left blank".
    static let blankFork: Data = {
        var f = Data(count: 286)
        f.putBig(UInt32(0x100), at: 0)
        f.putBig(UInt32(0x100), at: 4)
        f.putBig(UInt32(30), at: 12)
        f.replaceSubrange(16..<62, with: Data("This resource fork intentionally left blank   ".utf8))
        f.putBig(UInt32(0x100), at: 256)
        f.putBig(UInt32(0x100), at: 260)
        f.putBig(UInt32(30), at: 268)
        f.putBig(UInt16(28), at: 280)
        f.putBig(UInt16(30), at: 282)
        f.putBig(UInt16(0xFFFF), at: 284)
        return f
    }()
}

extension Data {
    mutating func putBig<T: FixedWidthInteger>(_ value: T, at offset: Int) {
        Swift.withUnsafeBytes(of: value.bigEndian) {
            replaceSubrange(startIndex + offset..<startIndex + offset + MemoryLayout<T>.size, with: $0)
        }
    }

    init(hex: String) {
        let digits = Array(hex.filter(\.isHexDigit))
        self.init(stride(from: 0, to: digits.count, by: 2).map { UInt8(String(digits[$0...$0 + 1]), radix: 16)! })
    }
}
