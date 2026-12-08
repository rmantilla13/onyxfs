import Foundation
import Testing
@testable import OnyxFSCore

private func scratch(_ name: String) -> URL {
    FileManager.default.temporaryDirectory
        .appendingPathComponent("onyxfs-tests-\(name)-\(UUID().uuidString)", isDirectory: true)
}

/// The drive's icon on the disk: put there as it mounts, kept current as
/// the app's icon changes, and never over the person's own. Finder shows it
/// for the custom-icon flag in the root's Finder info, which the kernel
/// reads from the volume (as the xattr handler's com.apple.FinderInfo on
/// "/"; tried on a real FSKit volume).
@Suite struct VolumeIconPlacementTests {
    let icon = Data("icns-first".utf8)
    let redrawn = Data("icns-second".utf8)

    func placed(_ store: LocalStore) async throws -> (icon: Data, flags: UInt16?) {
        let icon = try await store.read(LocalStore.volumeIconPath, at: 0, count: 1 << 20)
        let info = try? await store.attribute(FinderInfo.attribute, of: "/")
        return (icon, info.flatMap(FinderInfo.flags))
    }

    @Test func placedAtTheRootWithTheFlagThatShowsIt() async throws {
        let dir = scratch("icon")
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try LocalStore(directory: dir)
        try await store.placeVolumeIcon(icon)
        #expect(await store.names(in: "/") == [".VolumeIcon.icns"], "and no `._.`")
        #expect(LocalOnly.isLocalOnly(".VolumeIcon.icns"), "never uploaded")
        let first = try await placed(store)
        #expect(first.icon == icon && first.flags == FinderInfo.hasCustomIcon)
        #expect(try await store.attribute(FinderInfo.attribute, of: "/") == FinderInfo.setting(FinderInfo.hasCustomIcon, in: nil))

        // Mounted again, nothing to do: nothing is written.
        let before = await store.modified(LocalStore.volumeIconPath)
        let writes = await store.disk
        try await Task.sleep(for: .milliseconds(20))
        try await store.placeVolumeIcon(icon)
        #expect(await store.modified(LocalStore.volumeIconPath) == before)
        #expect(await store.disk == writes)

        // Drawn anew (a new colour, a new design): the disk gets it, even
        // in a store opened afresh, as at the next mount.
        let again = try LocalStore(directory: dir)
        try await again.placeVolumeIcon(redrawn)
        #expect(try await placed(again).icon == redrawn)
    }

    @Test func thePersonsOwnIconStays() async throws {
        let dir = scratch("theirs")
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try LocalStore(directory: dir)
        try await store.placeVolumeIcon(icon)

        // Get Info › paste: Finder writes the disk an icon of its own.
        let theirs = Data("their own icns".utf8)
        try await store.truncate(LocalStore.volumeIconPath, to: 0)
        _ = try await store.write(LocalStore.volumeIconPath, at: 0, theirs)
        try await store.placeVolumeIcon(redrawn)
        #expect(try await placed(store).icon == theirs)
        #expect(try await placed(try LocalStore(directory: dir)).icon == theirs, "and at every mount after")

        // An icon the disk had before Onyx drew one is theirs too.
        let other = scratch("before")
        defer { try? FileManager.default.removeItem(at: other) }
        let earlier = try LocalStore(directory: other)
        try await earlier.createFile(LocalStore.volumeIconPath)
        _ = try await earlier.write(LocalStore.volumeIconPath, at: 0, theirs)
        try await earlier.placeVolumeIcon(icon)
        #expect(try await earlier.read(LocalStore.volumeIconPath, at: 0, count: 100) == theirs)
        await #expect(throws: LocalStore.Failure.posix(ENOATTR), "their flag is theirs to set") {
            try await earlier.attribute(FinderInfo.attribute, of: "/")
        }
    }

    @Test func ourOwnBytesAreOursWithoutTheRecord() async throws {
        // An older Onyx saved the store's index without the record.
        let dir = scratch("lost")
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try LocalStore(directory: dir)
        try await store.createFile(LocalStore.volumeIconPath)
        _ = try await store.write(LocalStore.volumeIconPath, at: 0, icon)
        try await store.placeVolumeIcon(icon)
        #expect(try await placed(store).flags == FinderInfo.hasCustomIcon)
        try await store.placeVolumeIcon(redrawn)
        #expect(try await placed(store).icon == redrawn, "and redrawn from then on")
    }

    @Test func removedItComesBackAsTheDisksOwn() async throws {
        let dir = scratch("removed")
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try LocalStore(directory: dir)
        try await store.placeVolumeIcon(icon)
        // Get Info › Delete: the icon file goes, and Finder clears the flag,
        // which leaves the root's Finder info all zeros: none at all.
        await store.remove(LocalStore.volumeIconPath)
        try await store.setAttribute(FinderInfo.attribute, of: "/", to: Data(count: 32))
        #expect(await store.attributeNames(of: "/").isEmpty)
        try await store.placeVolumeIcon(icon)
        let back = try await placed(store)
        #expect(back.icon == icon && back.flags == FinderInfo.hasCustomIcon)
    }

    @Test func theRootsOtherFinderInfoIsKept() async throws {
        let dir = scratch("root")
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try LocalStore(directory: dir)
        let window = Data([0, 10, 0, 20, 1, 44, 2, 88]) // where Finder had the root's window
        try await store.setAttribute(FinderInfo.attribute, of: "/", to: window + Data([0x00, 0x10]) + Data(count: 22))
        try await store.placeVolumeIcon(icon)
        let info = try await store.attribute(FinderInfo.attribute, of: "/")
        #expect(FinderInfo.flags(of: info) == 0x0410)
        #expect(info.prefix(8) == window)
    }

    /// An older onyxfs put the flag in the root's `._.`, where the kernel
    /// read it then: opened now, it is the root's Finder info, and the icon
    /// shows as before.
    @Test func theFlagAnOlderOnyxPlacedCarriesOver() async throws {
        let dir = scratch("older")
        defer { try? FileManager.default.removeItem(at: dir) }
        let older = try LocalStore(directory: dir)
        for (path, bytes) in [(LocalStore.volumeIconPath, icon), ("/._.", KernelWritten.root)] {
            try await older.createFile(path)
            _ = try await older.write(path, at: 0, bytes)
        }

        let store = try LocalStore(directory: dir)
        #expect(await store.names(in: "/") == [".VolumeIcon.icns"])
        #expect(try await placed(store).flags == FinderInfo.hasCustomIcon)
        try await store.placeVolumeIcon(icon)
        let now = try await placed(store)
        #expect(now.icon == icon && now.flags == FinderInfo.hasCustomIcon)
    }
}
