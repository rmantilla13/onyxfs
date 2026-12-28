import Foundation
import Testing
@testable import OnyxFSCore

/// What Finder copying files onto a disk costs this Mac, for the attributes
/// the files carry (provenance, quarantine, when they were last opened):
/// kept in AppleDouble files beside each one, as the kernel writes them on a
/// volume that keeps none itself, or kept by the volume. The engine is asked
/// what the kernel asks it in each case. Off by default; run it in release:
///
///     ONYXFS_BENCH=1 swift test -c release --package-path OnyxKit --filter AttributeCost
///
/// `ONYXFS_BENCH_FILES` sets how many files are copied (2,000).
@Suite(.serialized, .enabled(if: ProcessInfo.processInfo.environment["ONYXFS_BENCH"] != nil))
struct AttributeCostTests {
    static let files = Int(ProcessInfo.processInfo.environment["ONYXFS_BENCH_FILES"] ?? "") ?? 2000

    /// What a downloaded file copied by Finder brings along.
    static let attributes: [(String, Data)] = [
        ("com.apple.provenance", Data([1, 2, 0, 0x11, 0xE5, 0xD6, 0x12, 0x7C, 0x89, 0x87, 0x4E])),
        ("com.apple.quarantine", Data("0083;66f6a8b1;Safari;7C3B9F2E-1D4A-4F6B-9E8C-2A5D7B1C3E9F".utf8)),
        ("com.apple.lastuseddate#PS", Data([0xE8, 0x80, 0x03, 0x66, 0, 0, 0, 0, 0xE4, 0x6E, 0x40, 0x01, 0, 0, 0, 0])),
    ]

    enum Way: String {
        case none = "no attributes (the floor)", appleDouble = "in AppleDouble files", native = "the volume's own"
    }

    @Test func copyingFilesThatCarryAttributes() async throws {
        print("onyxfs attributes: \(Self.files) files copied into one folder, \(Self.attributes.count) attributes each")
        for way in [Way.none, .appleDouble, .native] { try await run(way) }
    }

    /// The one mount that takes in what an older onyxfs left: a store of
    /// `._` files the kernel wrote (index.json from before, as every Mac
    /// has one), each a real file's. Then the mount after it.
    @Test func theFirstMountAfterTheUpdate() async throws {
        for count in [3000, 10_000] {
            let dir = try temporaryFolder("first-mount")
            defer { try? FileManager.default.removeItem(at: dir) }
            let blobs = dir.appendingPathComponent("blobs")
            try FileManager.default.createDirectory(at: blobs, withIntermediateDirectories: true)
            var files: [String: LocalStore.Entry] = [:]
            for n in 0..<count {
                let blob = "AD\(n)"
                try KernelWritten.tagged.write(to: blobs.appendingPathComponent(blob))
                files["/Shoot/Day \(n % 10)/Card \(n % 4)/._IMG_\(n).jpg"] = LocalStore.Entry(blob: blob, directory: false, modified: 1_700_000_000)
            }
            var older = LocalStore.Index()
            older.files = files
            try JSONEncoder().encode(older).write(to: dir.appendingPathComponent(LocalStore.indexFile))
            let before = try Self.usage(dir)

            let clock = ContinuousClock()
            var store: LocalStore?
            let first = try clock.measure { store = try LocalStore(directory: dir) }
            let names = await store?.attributeNames(of: "/Shoot/Day 1/Card 1/IMG_1.jpg") ?? []
            store = nil
            let after = try Self.usage(dir)
            let live = liveBytes()
            let next = try clock.measure { store = try LocalStore(directory: dir) }
            let held = liveBytes() - live
            print(String(format: "\n%d `._` files: the first mount took them in in %.0f ms (%d attributes each); the next opened in %.1f ms holding %d KB",
                         count, first.seconds * 1000, names.count, next.seconds * 1000, held / 1024))
            print("  on disk: \(before.files) files, \(before.bytes / 1024) KiB → \(after.files) files, \(after.bytes / 1024) KiB "
                  + "(index.json \(before.index / 1024) → \(after.index / 1024) KiB)")
            store = nil
        }
    }

    func run(_ way: Way) async throws {
        let folder = try temporaryFolder("attribute-cost")
        defer { try? FileManager.default.removeItem(at: folder) }
        let bridge = QuietBridge()
        let local = try LocalStore(directory: folder.appendingPathComponent("local"))
        var engine = DriveEngine(bridge: bridge, volume: try await bridge.volume(),
                                 staging: try StagingArea(directory: folder.appendingPathComponent("staging")), local: local)
        let dir = try await engine.create("Copied", in: DriveEngine.rootID, isDirectory: true)
        let bytes = Data(repeating: 7, count: 1024)

        let clock = ContinuousClock()
        let start = clock.now
        for i in 0..<Self.files {
            let name = "IMG_\(i).jpg"
            let file = try await engine.create(name, in: dir.id, isDirectory: false)
            _ = try await engine.write(file.id, at: 0, data: bytes)
            try await engine.finishWriting(file.id)
            switch way {
            case .none:
                break
            case .native:
                for (attribute, value) in Self.attributes {
                    try await engine.setXattr(named: attribute, of: file.id, to: value, createOnly: false, replaceOnly: false)
                }
            case .appleDouble:
                // xnu's default_setxattr: the `._` file looked for, made and
                // laid out (create_xattrfile), then for each attribute its
                // header read and written back whole.
                let double = "._" + name
                _ = try? await engine.lookup(double, in: dir.id)
                let made = try await engine.create(double, in: dir.id, isDirectory: false)
                _ = try await engine.write(made.id, at: 0, data: KernelAppleDouble.file(attributes: []))
                for count in 1...Self.attributes.count {
                    _ = try await engine.read(made.id, at: 0, count: 4096)
                    _ = try await engine.write(made.id, at: 0, data: KernelAppleDouble.file(attributes: Array(Self.attributes.prefix(count))))
                }
            }
        }
        let copying = clock.now - start

        let onDisk = try Self.usage(folder.appendingPathComponent("local"))
        // The next mount: the store read back, and the folder listed afresh.
        let opening = try clock.measure { _ = try LocalStore(directory: folder.appendingPathComponent("local")) }
        engine = DriveEngine(bridge: bridge, volume: try await bridge.volume(),
                             staging: try StagingArea(directory: folder.appendingPathComponent("staging2")),
                             local: try LocalStore(directory: folder.appendingPathComponent("local")))
        let listStart = clock.now
        let again = try await engine.lookup("Copied", in: DriveEngine.rootID)
        let listed = try await engine.children(of: again.id)
        let listing = clock.now - listStart

        print("\n\(way.rawValue)")
        print(String(format: "  copying:   %6.2f s  (%.2f ms a file)", copying.seconds, copying.seconds * 1000 / Double(Self.files)))
        print("  on disk:   \(onDisk.files) files, \(onDisk.bytes / 1024) KiB (index.json \(onDisk.index / 1024) KiB)")
        // Mounted again by this onyxfs, AppleDouble files are taken in:
        // theFirstMountAfterTheUpdate has that, as a store from before has them.
        guard way != .appleDouble else { return }
        print(String(format: "  next mount: store opened in %.1f ms, the folder listed in %.1f ms (%d entries)",
                     opening.seconds * 1000, listing.seconds * 1000, listed.count))
    }

    static func usage(_ folder: URL) throws -> (files: Int, bytes: Int, index: Int) {
        var files = 0, bytes = 0, index = 0
        let keys: Set<URLResourceKey> = [.totalFileAllocatedSizeKey, .isRegularFileKey]
        for case let url as URL in FileManager.default.enumerator(at: folder, includingPropertiesForKeys: Array(keys)) ?? .init() {
            let values = try url.resourceValues(forKeys: keys)
            guard values.isRegularFile == true else { continue }
            files += 1
            bytes += values.totalFileAllocatedSize ?? 0
            if url.lastPathComponent == "index.json" { index = values.totalFileAllocatedSize ?? 0 }
        }
        return (files, bytes, index)
    }
}

/// A bridge that takes every change: folders and the names of files.
private actor QuietBridge: EngineBridge {
    var folders: Set<String> = ["/"]
    var files: [String: String] = [:]

    func volume() async throws -> BridgeVolume { BridgeVolume(name: "Bench", readOnly: false) }
    func list(_ path: String) async throws -> [BridgeEntry] {
        guard folders.contains(path) else { throw BridgeFailure.notFound }
        let parent: (String) -> String = { ($0 as NSString).deletingLastPathComponent }
        let name: (String) -> String = { ($0 as NSString).lastPathComponent }
        return folders.filter { $0 != "/" && parent($0) == path }.map { BridgeEntry(name: name($0), isDirectory: true) }
            + files.filter { parent($0.key) == path }.map {
                BridgeEntry(name: name($0.key), isDirectory: false, id: $0.value, size: 1024, version: "v1")
            }
    }
    func putFile(_ path: String, from: URL, modified: Date?, created: Date?) async throws -> BridgeEntry {
        let id = "f\(files.count + 1)"
        files[path] = id
        return BridgeEntry(name: (path as NSString).lastPathComponent, isDirectory: false, id: id,
                           size: 1024, version: "v1", pending: true)
    }
    func mkdir(_ path: String) async throws -> BridgeEntry {
        folders.insert(path)
        return BridgeEntry(name: (path as NSString).lastPathComponent, isDirectory: true)
    }
    func rename(_ from: String, to: String, replace: Bool) async throws -> BridgeEntry { throw BridgeFailure.notFound }
    func delete(_ path: String) async throws {}
    func changes(since generation: UInt64) async throws -> BridgeChanges {
        try await Task.sleep(nanoseconds: 60_000_000_000)
        throw BridgeFailure.disconnected
    }
    func reader(for entry: BridgeEntry) async throws -> any ByteSource { throw BridgeFailure.notFound }
}

extension Duration {
    var seconds: Double { Double(components.seconds) + Double(components.attoseconds) / 1e18 }
}

private func liveBytes() -> Int {
    var stats = malloc_statistics_t()
    malloc_zone_statistics(nil, &stats)
    return Int(stats.size_in_use)
}
