import Foundation

/// The AppleDouble files (`._name`) macOS keeps an item's Finder info and
/// extended attributes in, on a volume that does not keep them itself. An
/// onyxfs volume keeps them itself now, but an older one's xattr handler
/// named no attributes (FSKit's "limited" support), so the kernel wrote
/// every one of them to a `._` file — which LocalOnly kept on this Mac. A
/// folder's are in `._<folder>` beside it; the root, with nothing beside it,
/// has `._.`.
///
/// Read, never written: LocalStore turns each one into its item's own
/// attributes (`adoptAppleDoubleFiles`). The layout is xnu's (vfs_xattr.c):
/// a header naming two entries, Finder info then resource fork; the
/// attributes in the Finder info entry after its 32 bytes, under an "ATTR"
/// header. Big-endian throughout.
enum AppleDouble {
    /// The root folder's.
    static let rootName = "._."

    static let magic: UInt32 = 0x0005_1607
    static let version: UInt32 = 0x0002_0000
    static let finderInfoEntry: UInt32 = 9
    static let resourceForkEntry: UInt32 = 2
    /// The resource fork the kernel writes into every `._` file it makes, a
    /// header and nothing in it: not a resource fork of the item's.
    static let blankResourceForkTag = Data("This resource fork intentionally left blank   ".utf8)
    static let blankResourceForkLength = 286
    static let resourceForkAttribute = "com.apple.ResourceFork"
    /// Where the attribute entries must end (xnu's ATTR_MAX_HDR_SIZE).
    static let headerLimit = 64 << 10

    struct Contents: Equatable {
        /// 32 bytes; nil when there are none, or only zeros.
        var finderInfo: Data?
        /// Nil when there is none, or only the kernel's blank one.
        var resourceFork: Data?
        var attributes: [Attribute] = []

        struct Attribute: Equatable {
            var name: String
            var value: Data
        }

        /// Everything, as the item's extended attributes.
        var all: [Attribute] {
            var all: [Attribute] = []
            if let finderInfo { all.append(Attribute(name: FinderInfo.attribute, value: finderInfo)) }
            if let resourceFork { all.append(Attribute(name: AppleDouble.resourceForkAttribute, value: resourceFork)) }
            return all + attributes
        }
    }

    /// What an AppleDouble file holds; nil for anything that is not one.
    static func contents(of data: Data) -> Contents? {
        let d = Data(data) // indexed from 0
        guard d.count >= 26, d.uint32(at: 0) == magic, d.uint32(at: 4) == version else { return nil }
        var contents = Contents()
        for i in 0..<Int(d.uint16(at: 24)) {
            let entry = 26 + i * 12
            guard entry + 12 <= d.count else { return nil }
            let offset = Int(d.uint32(at: entry + 4)), length = Int(d.uint32(at: entry + 8))
            guard offset <= d.count, length <= d.count - offset else { return nil }
            switch d.uint32(at: entry) {
            case finderInfoEntry where length >= FinderInfo.size:
                let info = d.subdata(in: offset..<offset + FinderInfo.size)
                if !FinderInfo.isEmpty(info) { contents.finderInfo = info }
                // The attributes: after the Finder info and two bytes of
                // padding, "ATTR" and a header 36 bytes long, the count of
                // entries at 34; each entry the value's offset and length,
                // flags, and the name's length (with its NUL) and name,
                // padded to 4 bytes. Held to what xnu writes: the entries
                // within the first 64 KiB, and values that do not overlap,
                // so no more of them all told than the file holds — else a
                // small file could name the same bytes thousands of times.
                let header = offset + FinderInfo.size + 2
                guard length >= FinderInfo.size + 2 + 36, d.subdata(in: header..<header + 4) == Data("ATTR".utf8) else { continue }
                let entriesEnd = min(d.count, headerLimit)
                var at = header + 36, values = 0
                for _ in 0..<Int(d.uint16(at: header + 34)) {
                    guard at + 11 <= entriesEnd else { return nil }
                    let valueAt = Int(d.uint32(at: at)), valueLength = Int(d.uint32(at: at + 4))
                    let nameLength = Int(d[at + 10])
                    values += valueLength
                    guard at + 11 + nameLength <= entriesEnd, valueAt <= d.count, valueLength <= d.count - valueAt,
                          values <= d.count else { return nil }
                    let name = d.subdata(in: at + 11..<at + 11 + nameLength).prefix { $0 != 0 }
                    // Finder info and the resource fork have entries of
                    // their own: one by those names here is not theirs.
                    if !name.isEmpty, let name = String(data: name, encoding: .utf8),
                       name != FinderInfo.attribute, name != resourceForkAttribute {
                        contents.attributes.append(Contents.Attribute(name: name, value: d.subdata(in: valueAt..<valueAt + valueLength)))
                    }
                    at = (at + 11 + nameLength + 3) & ~3
                }
            case resourceForkEntry where length > 0:
                let fork = d.subdata(in: offset..<offset + length)
                let tag = 16..<16 + blankResourceForkTag.count
                if length == blankResourceForkLength, fork.subdata(in: tag) == blankResourceForkTag { continue }
                contents.resourceFork = fork
            default:
                continue
            }
        }
        return contents
    }
}

/// Finder's 32 bytes about an item, its `com.apple.FinderInfo` attribute:
/// type and creator, flags, where it sits in its window. Big-endian.
enum FinderInfo {
    static let attribute = "com.apple.FinderInfo"
    static let size = 32
    /// Finder's "this item has an icon of its own" (kHasCustomIcon): for a
    /// disk, `.VolumeIcon.icns` at its root.
    static let hasCustomIcon: UInt16 = 0x0400
    static let flagsOffset = 8

    static func flags(of info: Data) -> UInt16? {
        info.count == size ? Data(info).uint16(at: flagsOffset) : nil
    }

    /// `info` with `flags` set among its Finder flags and the rest as it
    /// was; with none (or none of the right size), only the flags.
    static func setting(_ flags: UInt16, in info: Data?) -> Data {
        var d = info.flatMap { $0.count == size ? Data($0) : nil } ?? Data(count: size)
        let value = (d.uint16(at: flagsOffset) | flags).bigEndian
        Swift.withUnsafeBytes(of: value) { d.replaceSubrange(flagsOffset..<flagsOffset + 2, with: $0) }
        return d
    }

    /// Only zeros: as good as none, which is how macOS's own file systems
    /// keep it (asked for, they answer that there is none).
    static func isEmpty(_ info: Data) -> Bool { info.allSatisfy { $0 == 0 } }
}

private extension Data {
    func uint32(at offset: Int) -> UInt32 {
        self[startIndex + offset..<startIndex + offset + 4].reduce(0) { $0 << 8 | UInt32($1) }
    }

    func uint16(at offset: Int) -> UInt16 {
        self[startIndex + offset..<startIndex + offset + 2].reduce(0) { $0 << 8 | UInt16($1) }
    }
}
