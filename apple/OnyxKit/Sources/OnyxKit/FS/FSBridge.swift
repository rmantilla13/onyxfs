import Foundation

/// The onyxfs routes on the bridge's listener (`/fs/v1/…`): the sessions,
/// and one FSResponder per drive mounted as a disk.
///
/// The socket layer (the Mac app's DAVServer) sends every request under
/// `/fs/v1/` here instead of to a WebDAV route. Only `POST /fs/v1/session`
/// is answered without a session — it is where a ticket is traded for one —
/// and everything else goes to the responder of the session's own drive, so
/// a session reaches nothing else. The WebDAV routes neither take a session
/// key nor are reachable here with rclone's token.
public final class FSBridge: @unchecked Sendable {
    public let sessions: FSSessions
    private let lock = NSLock()
    private var responders: [String: FSResponder] = [:]
    /// Where each drive's writes go (the app's DriveWriter), for drives this
    /// account may change.
    private var writers: [String: any FSWriteTarget] = [:]
    /// `changes` long-polls under way, by session, and in all.
    /// Each drive's read-only flag as last asked (`readOnly(_:_:)`), so an
    /// upload to one that is refuses before its bytes are taken in.
    private var readOnlyScopes: [String: Bool] = [:]
    private var polls: [String: Int] = [:]
    private var pollCount = 0
    /// Told what each disk moved, as its extension reports it.
    private var activityHandler: (@Sendable (_ scope: String, _ moved: FSActivity) -> Void)?
    /// Told of an unzip Archive Utility could not do on a disk.
    private var unzipHandler: (@Sendable (_ scope: String, _ failure: FSUnzipFailure) -> Void)?

    /// The resource URL's scheme. Not `onyxfs:`, which is the app's own
    /// sign-in hand-off scheme (CFBundleURLSchemes): a URL of that scheme
    /// opened anywhere would go to the app, not to FSKit.
    public static let resourceScheme = "onyxfs-drive"
    public static let prefix = "/fs/v1/"
    /// The ticket's body: a ticket is 43 characters; nothing more is waited
    /// for from a caller that has no session yet.
    public static let maxExchangeBody = 4 * 1024
    /// Anything else's body: the small JSON of a mkdir or a rename. A
    /// file's bytes (`PUT /fs/v1/file`) are not held but written to disk as
    /// they arrive (Admission.acceptFile).
    public static let maxRequestBody = 64 * 1024
    /// The largest file a drive takes: storage's own limit for one object.
    public static let maxFileBody: Int64 = 5 << 40
    /// Long-polls hold a connection each while they wait, and the listener
    /// has a fixed number (DAVServer.maxConnections) shared with rclone. An
    /// extension keeps one going per disk; these leave most of the room to
    /// everything else whatever a caller with a session does.
    public static let maxPollsPerSession = 4
    public static let maxPolls = 32

    public init(sessions: FSSessions = FSSessions()) {
        self.sessions = sessions
    }

    // MARK: - Drives

    /// Answer for `responder.scope` from now on, in place of any responder
    /// it had. Its sessions carry on.
    public func register(_ responder: FSResponder) {
        lock.withLock { responders[responder.scope] = responder }
    }

    public func responder(for scope: String) -> FSResponder? {
        lock.withLock { responders[scope] }
    }

    /// Where `scope`'s writes go from now on (nil: nowhere — read-only).
    public func setWriter(_ writer: (any FSWriteTarget)?, for scope: String) {
        lock.withLock { writers[scope] = writer }
    }

    func writer(for scope: String) -> (any FSWriteTarget)? {
        lock.withLock { writers[scope] }
    }

    /// Hear what each disk moved (`POST /fs/v1/activity`): the drive's
    /// scope, and the bytes its extension counted since its last report.
    public func onActivity(_ handler: @escaping @Sendable (_ scope: String, _ moved: FSActivity) -> Void) {
        lock.withLock { activityHandler = handler }
    }

    /// Hear of an unzip Archive Utility could not do on a disk (`POST
    /// /fs/v1/unzip`): the drive's scope, and where in it.
    public func onUnzipFailed(_ handler: @escaping @Sendable (_ scope: String, _ failure: FSUnzipFailure) -> Void) {
        lock.withLock { unzipHandler = handler }
    }

    /// The drive is unmounted, or gone: its sessions and tickets end, and
    /// nothing more is answered for it.
    public func end(scope: String) {
        sessions.end(scope: scope)
        lock.withLock {
            _ = responders.removeValue(forKey: scope)
            _ = writers.removeValue(forKey: scope)
            _ = readOnlyScopes.removeValue(forKey: scope)
        }
    }

    /// Signed out.
    public func endAll() {
        sessions.endAll()
        lock.withLock {
            responders = [:]
            writers = [:]
            readOnlyScopes = [:]
        }
    }

    /// Where FSKit mounts a drive from:
    /// `onyxfs-drive://127.0.0.1:<port>/<scope>?ticket=<t>&name=<name>&v=1`.
    ///
    /// `mount` shows this URL to every account on this Mac, so all it holds
    /// is a ticket good for one exchange, for two minutes (FSSessions). The
    /// name is there so FSKit's probe can name the volume without spending
    /// the ticket; it is the disk's name as `volume` gives it
    /// (FSResponder.volumeName). Everything in the URL is percent-encoded
    /// but RFC 3986's unreserved characters.
    public static func resourceURL(port: UInt16, scope: String, ticket: String, name: String) -> URL {
        let enc = DAVResponder.percentEncode
        let volume = enc(FSResponder.volumeName(name))
        let url = "\(resourceScheme)://127.0.0.1:\(port)/\(enc(scope))?ticket=\(enc(ticket))&name=\(volume)&v=1"
        // Only unreserved characters and %XX between fixed delimiters, which
        // always parses.
        return URL(string: url)!
    }

    // MARK: - The socket layer

    /// Whether a request-target is this bridge's to answer.
    public static func handles(_ target: String) -> Bool {
        let path = Self.path(of: target)
        return path == "/fs/v1" || path.hasPrefix(prefix)
    }

    public enum Admission: Equatable {
        /// Take the body, up to this many bytes, and answer (`respond`).
        case accept(maxBody: Int)
        /// A file's bytes: written to a file as they arrive, never held, up
        /// to this many; the request then carries it as `bodyFile`.
        case acceptFile(maxBytes: Int64)
        /// No session: answer `unauthorized` and close, waiting for no body.
        case refuse
        /// Refused before the body: answer `rejection(status:message:errno:)`
        /// and close, reading none of it.
        case reject(status: Int, message: String, errno: Int32?)
    }

    /// What the socket layer does once a request's headers are in: whoever
    /// has no session gets no body waited for or held. `respond` checks
    /// again, as for any caller.
    ///
    /// An upload is refused here, before a byte of it is written to this
    /// Mac's disk, when it could never be taken: a drive known to be view-only,
    /// a path the write would refuse, or more than this Mac has room for.
    /// `respond` checks all of it again once the body is in.
    public func admit(method: String, target: String, authorization: String?, contentLength: Int64? = nil,
                      freeBytes: () -> Int64? = FSBridge.spoolFreeBytes) -> Admission {
        if method == "POST", Self.route(target) == "session" { return .accept(maxBody: Self.maxExchangeBody) }
        guard let session = sessions.session(for: authorization) else { return .refuse }
        guard method == "PUT", Self.route(target) == "file" else { return .accept(maxBody: Self.maxRequestBody) }
        if writer(for: session.scope) == nil || lock.withLock({ readOnlyScopes[session.scope] }) == true {
            return .reject(status: 403, message: Self.viewOnlyMessage, errno: nil)
        }
        if let problem = Self.query(target).flatMap({ $0["path"] }).map(Self.pathProblem) ?? "PUT /fs/v1/file needs ?path=." {
            return .reject(status: 400, message: problem, errno: nil)
        }
        if let length = contentLength, let free = freeBytes(), length > free - Self.spoolSpare {
            return .reject(status: 507, message: "This Mac has no room left for the copy.", errno: ENOSPC)
        }
        return .acceptFile(maxBytes: Self.maxFileBody)
    }

    /// What is kept free on the disk uploads are spooled to.
    static let spoolSpare: Int64 = 1 << 30

    /// Room on the disk DAVServer spools uploads to (the temporary folder's).
    public static func spoolFreeBytes() -> Int64? {
        let values = try? FileManager.default.temporaryDirectory
            .resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        return values?.volumeAvailableCapacityForImportantUsage
    }

    /// The answer to `.reject`, Content-Length set.
    public static func rejection(status: Int, message: String, errno: Int32?) -> DAVResponse {
        finished(FSResponder.error(status, message, errno: errno), method: "PUT")
    }

    static let viewOnlyMessage = "You can view this drive but not change it. Ask one of its owners for editor access."
    static var viewOnly: DAVResponse { FSResponder.error(403, viewOnlyMessage) }

    /// Why a path a write names can never be taken, or nil when it can: the
    /// same rules a read path is held to (FSResponder.mountedPath) — so
    /// "Collections/x" or "//Collections/x" is not a way past the
    /// Collections lock — names no file system allows, and macOS's own files,
    /// which stay on the Mac that made them.
    static func pathProblem(_ raw: String) -> String? {
        guard let path = FSResponder.mountedPath(raw), !path.isEmpty else {
            return "That is not a path in this drive: absolute, with no empty, “.” or “..” parts."
        }
        if path.split(separator: "/").contains(where: { $0.utf8.count > 255 }) { return "That name is too long." }
        if FSNames.isLocalOnly(path: path) { return "macOS's own files stay on this Mac: they are not sent to the drive." }
        return nil
    }

    /// Whether the drive is view-only for this account, as asked now; noted
    /// for `admit`.
    private func readOnly(_ scope: String, _ responder: FSResponder) async -> Bool {
        let readOnly = await responder.source.volumeInfo().readOnly
        note(scope, readOnly: readOnly)
        return readOnly
    }

    private func note(_ scope: String, readOnly: Bool) {
        lock.withLock { readOnlyScopes[scope] = readOnly }
    }

    public static var unauthorized: DAVResponse {
        var r = FSResponder.error(401, "This session is not valid. Mount the drive again.")
        r.headers.append(("WWW-Authenticate", #"Bearer realm="onyxfs""#))
        return finished(r, method: "GET")
    }

    // MARK: - Answering

    /// The answer to one request under `/fs/v1/`, Content-Length set.
    public func respond(to request: DAVRequest) async -> DAVResponse {
        let response = await answer(request)
        // An upload's body the writer did not take (refused, failed): gone.
        if let file = request.bodyFile { try? FileManager.default.removeItem(at: file) }
        return Self.finished(response, method: request.method)
    }

    /// Content-Length from the body a GET would carry, set once here, and
    /// HEAD given the headers alone — as DAVResponder does.
    static func finished(_ response: DAVResponse, method: String) -> DAVResponse {
        var r = response
        r.headers.removeAll { $0.0.lowercased() == "content-length" }
        r.headers.append(("Content-Length", String(r.body.length)))
        if method == "HEAD" { r.body = .empty }
        return r
    }

    private func answer(_ request: DAVRequest) async -> DAVResponse {
        let route = Self.route(request.target)
        if route == "session", request.method == "POST" { return await exchange(request.body) }

        guard let session = sessions.session(for: request.headers["authorization"]) else { return Self.unauthorized }
        guard let route, Self.readRoutes.contains(route) || Self.writeRoutes.contains(route)
                || route == "session" || route == "activity" || route == "unzip" else {
            return FSResponder.error(404, "There is no such endpoint.")
        }
        if route == "session" { return Self.notAllowed("POST") }
        if route == "activity" { return activity(request, session: session) }
        if route == "unzip" { return await unzipFailed(request, session: session) }
        if Self.writeRoutes.contains(route) { return await write(route, request, session: session) }
        guard request.method == "GET" || request.method == "HEAD" else { return Self.notAllowed("GET, HEAD") }
        guard let query = Self.query(request.target) else { return FSResponder.error(400, "The query is not valid.") }
        // Registered before its first ticket was issued, and forgotten only
        // with its sessions: missing here means it went just now.
        guard let responder = responder(for: session.scope) else { return gone(request) }

        switch route {
        case "list": return await responder.list(path: query["path"])
        case "stat": return await responder.stat(path: query["path"])
        case "source": return await responder.source(id: query["id"])
        case "data": return await responder.data(id: query["id"], range: request.headers["range"])
        case "volume":
            let scope = session.scope
            return await responder.volume { info in self.note(scope, readOnly: info.readOnly) }
        case "icon": return await responder.icon()
        default: // "changes"
            guard beginPoll(session) else {
                var busy = FSResponder.error(503, "Too many waits for changes at once.")
                busy.headers.append(("Retry-After", "5"))
                return busy
            }
            defer { endPoll(session) }
            let answer = await responder.changes(since: query["since"], wait: query["wait"])
            // Unmounted, or signed out, while it waited: nothing more for it.
            return sessions.session(for: request.headers["authorization"]) == nil ? Self.unauthorized : answer
        }
    }

    /// 1984-01-24 08:00:00 UTC, which Finder sets a file's birth time to
    /// while it copies into it (OnyxFSCore's BirthTime.busy). Never kept.
    static func isBusyBirthTime(_ seconds: Double) -> Bool { seconds == 443_779_200 }

    static let readRoutes: Set<String> = ["list", "stat", "source", "data", "changes", "volume", "icon"]
    static let writeRoutes: Set<String> = ["file", "mkdir", "rename", "item", "dates"]

    /// The write side (ONYXFS.md, "Writes"): Finder's changes, made on the
    /// server by the drive's writer, then answered with the entry as a
    /// listing would show it now.
    ///
    ///     PUT    /fs/v1/file?path=     the body is the whole file (new, or
    ///                                  new bytes for the one there)
    ///     POST   /fs/v1/mkdir          { "path": "/a/new" }
    ///     POST   /fs/v1/rename         { "from": …, "to": …, "replace": false }
    ///     DELETE /fs/v1/item?path=     to the web's trash (its flag decides)
    ///     POST   /fs/v1/dates          { "path": …, "btime": seconds } — a
    ///                                  birth time set after the file was
    ///                                  written (Finder sets a copy's then)
    ///
    /// A drive this account may only view answers 403 before anything is
    /// tried; the server checks each change again whatever the app thinks.
    private func write(_ route: String, _ request: DAVRequest, session: FSSessions.Session) async -> DAVResponse {
        guard let responder = responder(for: session.scope) else { return gone(request) }
        let allowed: String = switch route {
        case "file": "PUT"
        case "item": "DELETE"
        default: "POST"
        }
        guard request.method == allowed else { return Self.notAllowed(allowed) }
        guard let writer = writer(for: session.scope), await !readOnly(session.scope, responder) else { return Self.viewOnly }
        guard let query = Self.query(request.target) else { return FSResponder.error(400, "The query is not valid.") }
        let body = (try? JSONSerialization.jsonObject(with: request.body)) as? [String: Any] ?? [:]
        // Every path is held to the rules before anything is tried — and
        // before the Collections lock, which only knows paths that parse.
        let named = [query["path"], body["path"] as? String, body["from"] as? String, body["to"] as? String]
        if let problem = named.compactMap({ $0 }).lazy.compactMap(Self.pathProblem).first {
            return FSResponder.error(400, problem)
        }
        // The Collections folder shows the drive's own files again: a write
        // there would make real folders, or move or delete the real file. The
        // extension refuses it already; this answers an older one, or anyone.
        let touched = [query["path"], body["path"] as? String, body["from"] as? String, body["to"] as? String].compactMap { $0 }
        if await responder.isLocked(any: touched) {
            return FSResponder.error(403, "Collections are kept up to date by Onyx: their files can be opened and copied, not changed here.")
        }
        do {
            switch route {
            case "file":
                guard let path = query["path"], let file = request.bodyFile else {
                    return FSResponder.error(400, "PUT /fs/v1/file needs ?path= and the file as its body.")
                }
                let modified = request.headers["x-onyx-mtime"].flatMap(Double.init).map { Date(timeIntervalSince1970: $0) }
                // Finder's in-progress marker, from a 0.5.27 extension, is no birth time.
                let created = request.headers["x-onyx-btime"].flatMap(Double.init).flatMap { Self.isBusyBirthTime($0) ? nil : $0 }
                    .map { Date(timeIntervalSince1970: $0) }
                try await writer.write(path: path, from: file, modified: modified, created: created)
                return await responder.stat(path: path)
            case "dates":
                guard let path = body["path"] as? String, let btime = body["btime"] as? Double,
                      !FSBridge.isBusyBirthTime(btime) else {
                    return FSResponder.error(400, #"The body must be {"path": "…", "btime": seconds}."#)
                }
                try await writer.setCreated(path: path, created: Date(timeIntervalSince1970: btime))
                return FSResponder.json(200, ["ok": true])
            case "mkdir":
                guard let path = body["path"] as? String else { return FSResponder.error(400, #"The body must be {"path": "…"}."#) }
                try await writer.makeFolder(path: path)
                return await responder.stat(path: path)
            case "rename":
                guard let from = body["from"] as? String, let to = body["to"] as? String else {
                    return FSResponder.error(400, #"The body must be {"from": "…", "to": "…"}."#)
                }
                try await writer.move(from: from, to: to, replace: body["replace"] as? Bool ?? false)
                return await responder.stat(path: to)
            default: // "item"
                guard let path = query["path"] else { return FSResponder.error(400, "DELETE /fs/v1/item needs ?path=.") }
                try await writer.remove(path: path)
                return FSResponder.json(200, ["ok": true])
            }
        } catch let DriveWriter.Failure.posix(code, message) {
            let (status, fallback): (Int, String) = switch code {
            case EACCES, EPERM: (403, "Onyx did not allow this change.")
            case ENOENT: (404, "There is no such file or folder.")
            case EEXIST: (409, "Something by that name is already there.")
            case EDQUOT: (413, "There is no room for this in the drive.")
            case EINVAL, ENAMETOOLONG: (400, "That is not a name a file can have here.")
            case ENOTEMPTY: (409, "The folder is not empty.")
            case ENOTDIR: (409, "That is a file, not a folder.")
            case EISDIR: (409, "That is a folder, not a file.")
            case ENOSPC: (507, "This Mac has no room left for the copy.")
            default: (500, "The change could not be made.")
            }
            // What the status cannot say goes with it, so Finder reports it
            // as it is rather than as an I/O error (FSBridgeClient.namedErrnos).
            let named: Set<Int32> = [ENOTEMPTY, ENOTDIR, EISDIR, ENOSPC, ENAMETOOLONG]
            return FSResponder.error(status, message ?? fallback, errno: named.contains(code) ? code : nil)
        } catch {
            return FSResponder.error(500, error.localizedDescription)
        }
    }

    /// `POST /fs/v1/activity`: `{ "read": n, "download": n, "write": n }`,
    /// the bytes the session's disk moved since its last report, for the
    /// Activity window, and `"cache": n`, what its streaming cache holds now.
    /// A read-only disk reports too: reading is most of it. Tells the
    /// handler and nothing else; the answer carries nothing.
    private func activity(_ request: DAVRequest, session: FSSessions.Session) -> DAVResponse {
        guard request.method == "POST" else { return Self.notAllowed("POST") }
        guard let moved = try? JSONDecoder().decode(FSActivity.self, from: request.body), moved.isPlausible else {
            return FSResponder.error(400, #"The body must be {"read": n, "download": n, "write": n}, in bytes."#)
        }
        let handler = lock.withLock { activityHandler }
        handler?(session.scope, moved)
        return FSResponder.json(200, ["ok": true])
    }

    /// `POST /fs/v1/unzip`: `{ "folder", "zips", "unpacked",
    /// "unpackedCount", "placeholders" }` — Archive Utility could not unzip a
    /// zip from the internet in the session's own drive (FSUnzipFailure).
    /// Tells the handler, which unzips it; the answer carries nothing. Only
    /// a disk this account may write to asks: a view-only disk's would fail.
    private func unzipFailed(_ request: DAVRequest, session: FSSessions.Session) async -> DAVResponse {
        guard request.method == "POST" else { return Self.notAllowed("POST") }
        guard let failure = try? JSONDecoder().decode(FSUnzipFailure.self, from: request.body), failure.isPlausible else {
            return FSResponder.error(400, "The body must name a folder in the drive, and the zips, names and placeholders in it.")
        }
        guard writer(for: session.scope) != nil, let responder = responder(for: session.scope),
              await !readOnly(session.scope, responder) else {
            return FSResponder.error(403, "This drive can only be viewed.")
        }
        let handler = lock.withLock { unzipHandler }
        handler?(session.scope, failure)
        return FSResponder.json(200, ["ok": true])
    }

    /// `POST /fs/v1/session`: `{ "ticket": "…" }` for a session on the
    /// ticket's drive.
    private func exchange(_ body: Data) async -> DAVResponse {
        guard body.count <= Self.maxExchangeBody,
              let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
              let ticket = object["ticket"] as? String else {
            return FSResponder.error(400, #"The body must be {"ticket": "…"}."#)
        }
        guard let (key, scope) = sessions.exchange(ticket) else {
            return FSResponder.error(401, "This ticket is not valid: it is unknown, used or expired.")
        }
        guard let responder = responder(for: scope) else {
            // The drive went between the ticket and now.
            sessions.revoke(key)
            return FSResponder.error(401, "This drive is no longer mounted.")
        }
        _ = await readOnly(scope, responder)
        return await responder.sessionAnswer(key: key)
    }

    /// A drive unmounted between this request's session check and now: its
    /// sessions went with it, so the answer is the one that says so (401,
    /// mount again), not a 503 to be retried.
    private func gone(_ request: DAVRequest) -> DAVResponse {
        sessions.session(for: request.headers["authorization"]) == nil ? Self.unauthorized : FSResponder.unavailable
    }

    private static func notAllowed(_ allow: String) -> DAVResponse {
        var r = FSResponder.error(405, "Method not allowed.")
        r.headers.append(("Allow", allow))
        return r
    }

    private func beginPoll(_ session: FSSessions.Session) -> Bool {
        lock.withLock {
            guard pollCount < Self.maxPolls, polls[session.id, default: 0] < Self.maxPollsPerSession else { return false }
            polls[session.id, default: 0] += 1
            pollCount += 1
            return true
        }
    }

    private func endPoll(_ session: FSSessions.Session) {
        lock.withLock {
            let left = (polls[session.id] ?? 1) - 1
            polls[session.id] = left > 0 ? left : nil
            pollCount -= 1
        }
    }

    /// Long-polls under way; for tests.
    var pollsUnderWay: Int { lock.withLock { pollCount } }

    // MARK: - Request-targets

    /// The path of a request-target, without its query: origin-form as
    /// clients send it, or absolute-form, which HTTP/1.1 servers must take.
    static func path(of target: String) -> Substring {
        var raw = Substring(target)
        if let q = raw.firstIndex(of: "?") { raw = raw[..<q] }
        if let scheme = raw.range(of: "://"), !raw[..<scheme.lowerBound].contains("/") {
            let rest = raw[scheme.upperBound...]
            raw = rest.firstIndex(of: "/").map { rest[$0...] } ?? "/"
        }
        return raw
    }

    /// "list" for `/fs/v1/list?…`; nil for anything not one segment under
    /// the prefix.
    static func route(_ target: String) -> String? {
        let path = Self.path(of: target)
        guard path.hasPrefix(prefix) else { return nil }
        let name = path.dropFirst(prefix.count)
        return name.isEmpty || name.contains("/") ? nil : String(name)
    }

    /// The query's parameters, each name and value decoded on its own; the
    /// first of a repeated name counts. Strict, as DAVResponder decodes a
    /// path: "+" is a plus, not a space — URLComponents leaves "+" in a
    /// value as it is, and a file may be called "a+b.mov" — and a stray "%"
    /// makes the whole query invalid (nil) rather than guessed at.
    static func query(_ target: String) -> [String: String]? {
        guard let q = target.firstIndex(of: "?") else { return [:] }
        var out: [String: String] = [:]
        for pair in target[target.index(after: q)...].split(separator: "&", omittingEmptySubsequences: true) {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard let name = DAVResponder.percentDecode(parts[0]),
                  let value = parts.count > 1 ? DAVResponder.percentDecode(parts[1]) : "" else { return nil }
            if out[name] == nil { out[name] = value }
        }
        return out
    }
}

/// Where a drive's writes go: the app's DriveWriter, which makes each change
/// on the server with the device token (and so under the web's own rules).
/// Paths are the drive's ("/Footage/Take 1.mov"). Throws DriveWriter.Failure.
public protocol FSWriteTarget: Sendable {
    /// `file` is taken (moved away) by the writer when it succeeds.
    /// `modified` and `created`: the dates the file had where it was
    /// written (X-Onyx-Mtime, X-Onyx-Btime), kept on the server.
    func write(path: String, from file: URL, modified: Date?, created: Date?) async throws
    func makeFolder(path: String) async throws
    func move(from: String, to: String, replace: Bool) async throws
    func remove(path: String) async throws
    /// A birth time set after the file was written (POST /fs/v1/dates).
    func setCreated(path: String, created: Date) async throws
}

/// An unzip Archive Utility could not do on a disk (`POST /fs/v1/unzip`, from
/// OnyxFSCore's UnzipFailure): it unpacked a zip into its scratch folder
/// beside it and threw it all away, as it always does for a zip from the
/// internet on a drive, where it may not mark that folder with the zip's
/// quarantine. Paths are the drive's own; names are single names in it.
public struct FSUnzipFailure: Decodable, Sendable, Equatable {
    /// "/Footage": where the zip is.
    public var folder: String
    /// The zips there that came from the internet; the one is among them.
    public var zips: [String]
    /// The names at the top of what was unpacked — the zip's own — at most
    /// `maxNames`, and how many there were in all.
    public var unpacked: [String]
    public var unpackedCount: Int
    /// What Archive Utility made beside the zip for the result: still
    /// empty, named as the result would be. Archive Utility removes it once
    /// its error is closed, unless it is stopped first.
    public var placeholders: [String]

    public static let maxNames = 100

    public init(folder: String, zips: [String], unpacked: [String], unpackedCount: Int, placeholders: [String] = []) {
        self.folder = folder; self.zips = zips; self.unpacked = unpacked
        self.unpackedCount = unpackedCount; self.placeholders = placeholders
    }

    /// An absolute path in the drive with no "." or ".." in it; single names
    /// a file system takes; a zip at least; the counts in reason.
    var isPlausible: Bool {
        let segments = folder.split(separator: "/", omittingEmptySubsequences: false).dropFirst()
        let folderOK = folder == "/" || (folder.hasPrefix("/") && segments.allSatisfy { Self.isName(String($0)) })
        let names = zips + unpacked + placeholders
        return folderOK && !zips.isEmpty && zips.count <= Self.maxNames && unpacked.count <= Self.maxNames
            && placeholders.count <= Self.maxNames && (unpacked.count...1_000_000).contains(unpackedCount)
            && names.allSatisfy(Self.isName)
    }

    static func isName(_ name: String) -> Bool {
        !name.isEmpty && name != "." && name != ".." && !name.contains("/") && !name.contains("\0") && name.utf8.count <= 255
    }
}

/// What one disk moved since its last report (`POST /fs/v1/activity`), in
/// bytes: read by apps, fetched from storage, written by apps. A field left
/// out is 0.
public struct FSActivity: Decodable, Sendable, Equatable {
    public var read: Int64
    public var download: Int64
    public var write: Int64
    /// What the disk's streaming cache holds now, in bytes: the cache's own
    /// running total (ChunkStore), sent with each report and once as the
    /// disk mounts. Settings shows it without the cache being walked. Nil
    /// from an extension that does not say.
    public var cache: Int64?

    public init(read: Int64 = 0, download: Int64 = 0, write: Int64 = 0, cache: Int64? = nil) {
        self.read = read; self.download = download; self.write = write; self.cache = cache
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        read = try c.decodeIfPresent(Int64.self, forKey: .read) ?? 0
        download = try c.decodeIfPresent(Int64.self, forKey: .download) ?? 0
        write = try c.decodeIfPresent(Int64.self, forKey: .write) ?? 0
        cache = try c.decodeIfPresent(Int64.self, forKey: .cache)
    }

    private enum CodingKeys: String, CodingKey { case read, download, write, cache }

    /// None below zero, and none past a tebibyte: a second's worth, from a
    /// disk on this Mac. A cache past a pebibyte is not one either.
    var isPlausible: Bool {
        [read, download, write].allSatisfy { (0...(1 << 40)).contains($0) }
            && (cache.map { (0...(1 << 50)).contains($0) } ?? true)
    }
}
