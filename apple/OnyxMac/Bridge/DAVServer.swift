import Foundation
import Network
import OnyxKit

/// The local WebDAV endpoint that rclone mounts: HTTP on 127.0.0.1, one route
/// per mounted drive (`/<segment>/…`), each answered by a DAVResponder.
///
/// Only the wire lives here — parsing requests, writing responses, streaming
/// a pinned file's bytes. What to answer is DAVResponder's (OnyxKit), which is
/// tested on its own. Bound to loopback with a random port, so nothing else
/// on the network can reach it, and every request must carry the bearer
/// token rclone was started with, so no other process on this Mac can read
/// through this port.
///
/// That does not keep a mounted drive from another account on this Mac.
/// rclone serves each mount to macOS's NFS client from a port of its own on
/// 127.0.0.1, and that NFS server has no authentication: any local account,
/// or any app allowed to open network connections, can mount it and read
/// the drive, with rclone fetching through here on this account's token.
/// ~/Onyx and the mounts are private to this account (MountManager), which
/// closes the file-system way in, not that one. Closing it needs a transport
/// with no TCP listener (FSKit, or File Provider): ROADMAP, Phase 5.
///
/// The same listener answers the onyxfs extension, a drive mounted as a
/// disk through FSKit, under `/fs/v1/` (`fs`, FSBridge in OnyxKit). Those
/// routes take a session key the extension traded a one-time ticket for,
/// never the token above, and the token opens none of them.
final class DAVServer: @unchecked Sendable {
    let token: String
    /// The onyxfs routes: sessions, and a responder per drive mounted as a disk.
    let fs = FSBridge()
    private let queue = DispatchQueue(label: "io.onyxfs.dav", qos: .userInitiated)
    private var listener: NWListener?
    private var routes: [String: DAVResponder] = [:]
    private let lock = NSLock()
    private(set) var port: UInt16 = 0
    /// Connections open now; on `queue`.
    private var open = 0

    /// At most this many connections at once. Each rclone keeps a pool of
    /// its own, a couple of dozen at the most and mostly idle, so this is
    /// room for several drives — and a local process that opens hundreds of
    /// silent connections cannot use up the app's file descriptors, which
    /// every mount's reads, the offline copies and the sync all need too.
    static let maxConnections = 128
    /// A request that has begun must be whole this soon. It is never more
    /// than a header block and a small body from a process on this Mac, so
    /// only something trickling bytes on purpose takes longer.
    static let requestTimeout: TimeInterval = 15
    /// A keep-alive connection with no request this long is closed. rclone
    /// closes its own idle connections after a minute, so it normally goes
    /// first; this is for the ones nothing will ever use.
    ///
    /// Neither deadline runs while a request is being answered. So the
    /// onyxfs extension's `changes` long-poll, which waits up to 25 s for the
    /// drive to change, is never cut off, and nothing here had to be relaxed
    /// for it: its wait is capped by FSBridge (FSResponder.longestWait), and
    /// so is how many wait at once (FSBridge.maxPolls), leaving most of
    /// `maxConnections` to everything else.
    static let idleTimeout: TimeInterval = 90

    init() {
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        token = Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    /// Start listening; returns the port. Idempotent.
    func start() async throws -> UInt16 {
        if port != 0 { return port }
        // Upload bodies a crash left half-written: nothing will finish them.
        for name in (try? FileManager.default.contentsOfDirectory(atPath: Session.spoolDirectory.path)) ?? [] {
            try? FileManager.default.removeItem(at: Session.spoolDirectory.appendingPathComponent(name))
        }
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: params)
        self.listener = listener
        listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
        let port: UInt16 = try await withCheckedThrowingContinuation { continuation in
            var resumed = false
            listener.stateUpdateHandler = { state in
                guard !resumed else { return }
                switch state {
                case .ready:
                    resumed = true
                    continuation.resume(returning: listener.port?.rawValue ?? 0)
                case let .failed(error):
                    resumed = true
                    continuation.resume(throwing: error)
                default:
                    break
                }
            }
            listener.start(queue: queue)
        }
        self.port = port
        return port
    }

    func stop() {
        listener?.cancel()
        listener = nil
        port = 0
    }

    /// Route `/<segment>/…` to `responder` (nil removes it).
    func setRoute(_ segment: String, _ responder: DAVResponder?) {
        lock.lock(); defer { lock.unlock() }
        routes[segment] = responder
    }

    func baseURL(for segment: String) -> URL? {
        port == 0 ? nil : URL(string: "http://127.0.0.1:\(port)/\(segment)")
    }

    private func responder(for segment: String) -> DAVResponder? {
        lock.lock(); defer { lock.unlock() }
        return routes[segment]
    }

    // MARK: - Connections

    /// On `queue`, as the listener delivers them.
    private func accept(_ connection: NWConnection) {
        guard open < Self.maxConnections else {
            connection.cancel()
            return
        }
        open += 1
        connection.stateUpdateHandler = { [weak self, weak connection] state in
            switch state {
            case .failed:
                connection?.cancel()
            case .cancelled:
                // Once per connection, however it ended.
                self?.open -= 1
            default:
                break
            }
        }
        let session = Session(connection: connection, server: self, queue: queue)
        connection.start(queue: queue)
        session.readNext()
    }

    /// One keep-alive connection: read a request, answer it, read the next.
    /// Everything but the responder's own work runs on `queue`.
    private final class Session: @unchecked Sendable {
        let connection: NWConnection
        weak var server: DAVServer?
        let queue: DispatchQueue
        let token: String
        let fs: FSBridge
        var buffer = Data()
        /// An upload's body on its way to disk (FSBridge.Admission.acceptFile):
        /// never held in memory, however large the file.
        var spool: Spool?
        /// While one comes in — a file copied onto a drive in Finder — Onyx
        /// is kept out of App Nap (WorkActivity): App Nap would throttle
        /// the writing of it to disk, and so Finder's copy.
        var spooling: WorkActivity.Hold?
        /// Moved on by every deadline set or cleared, so only the latest one
        /// set can close the connection.
        var deadline = 0
        /// A request has begun arriving, and its deadline is set.
        var requestStarted = false

        static let maxHeader = 64 * 1024
        static let maxBody = 1024 * 1024
        /// An upload may take as long as it takes, but not stall: this long
        /// with no bytes and the connection closes.
        static let uploadIdle: TimeInterval = 120

        struct Spool {
            let url: URL
            let handle: FileHandle
            var remaining: Int64
            let method: String
            let target: String
            let headers: [String: String]
            let keepAlive: Bool
        }

        /// Where upload bodies are written while they arrive: the user's own
        /// temporary folder, so the upload queue (in Application Support, on
        /// the same disk) takes a finished one by renaming it.
        static let spoolDirectory: URL = {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("OnyxUploadSpool", isDirectory: true)
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            return dir
        }()

        init(connection: NWConnection, server: DAVServer, queue: DispatchQueue) {
            self.connection = connection
            self.server = server
            self.queue = queue
            token = server.token
            fs = server.fs
        }

        func readNext() {
            if spool != nil { receiveSpooled(); return }
            switch parse() {
            case let .request(request, keepAlive):
                // Answering takes as long as it takes; no deadline meanwhile.
                clearDeadline()
                requestStarted = false
                handle((request, keepAlive))
                return
            case .failed:
                return // answered, and closing
            case .needMore:
                // An upload whose body has begun: the rest of it goes to its
                // spool file. Read into the buffer instead, it would never
                // reach the file, and the upload would wait for bytes that
                // had already come.
                if spool != nil { receiveSpooled(); return }
            }
            if buffer.count > Self.maxHeader + Self.maxBody {
                fail(413); return
            }
            if buffer.isEmpty {
                setDeadline(DAVServer.idleTimeout)
            } else if !requestStarted {
                // Set once, when the request begins: more bytes, however
                // few at a time, do not buy it more time.
                requestStarted = true
                setDeadline(DAVServer.requestTimeout)
            }
            connection.receive(minimumIncompleteLength: 1, maximumLength: 256 * 1024) { [self] data, _, complete, error in
                if let data, !data.isEmpty { buffer.append(data) }
                if error != nil || (complete && (data?.isEmpty ?? true)) {
                    connection.cancel(); return
                }
                readNext()
            }
        }

        enum Parsed {
            case request(DAVRequest, keepAlive: Bool)
            case needMore
            case failed
        }

        /// A complete request from the buffer, removing it. A request this
        /// server cannot take (chunked bodies, oversized, garbled) is answered
        /// and the connection closed.
        private func parse() -> Parsed {
            guard let end = buffer.range(of: Data("\r\n\r\n".utf8)) else {
                if buffer.count > Self.maxHeader { fail(413); return .failed }
                return .needMore
            }
            guard let head = String(data: buffer[buffer.startIndex..<end.lowerBound], encoding: .utf8) else {
                fail(400); return .failed
            }
            var lines = head.components(separatedBy: "\r\n")
            let parts = lines.removeFirst().split(separator: " ", omittingEmptySubsequences: true)
            guard parts.count == 3 else { fail(400); return .failed }
            var headers: [String: String] = [:]
            for line in lines {
                guard let colon = line.firstIndex(of: ":") else { continue }
                let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
                let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                headers[name] = headers[name].map { "\($0), \(value)" } ?? value
            }
            // The token, as soon as the headers are in: whoever lacks it gets
            // no body waited for or held, and the connection closed. The
            // responder checks it again, as it does for any caller.
            let target = String(parts[1])
            var bodyLimit = Self.maxBody
            if FSBridge.handles(target) {
                // onyxfs: a session key, not the token — or, to get one, a
                // ticket in a body no bigger than a ticket needs.
                let declared = headers["content-length"].flatMap { Int64($0) }
                switch fs.admit(method: String(parts[0]), target: target, authorization: headers["authorization"],
                                contentLength: declared) {
                case .refuse:
                    fail(FSBridge.unauthorized); return .failed
                case let .reject(status, message, errno):
                    fail(FSBridge.rejection(status: status, message: message, errno: errno)); return .failed
                case let .accept(maxBody):
                    bodyLimit = maxBody
                case let .acceptFile(maxBytes):
                    return startSpool(method: String(parts[0]), target: target, headers: headers,
                                      bodyStart: end.upperBound, maxBytes: maxBytes,
                                      keepAlive: headers["connection"]?.lowercased() != "close" && parts[2] == "HTTP/1.1")
                }
            } else {
                guard DAVResponder.authorizes(headers["authorization"], token: token) else {
                    fail(401); return .failed
                }
            }
            if headers["transfer-encoding"]?.lowercased().contains("chunked") == true {
                // The mount is read-only: nothing it sends has a chunked body
                // worth reading. Refuse, and close rather than guess where the
                // body ends.
                fail(403); return .failed
            }
            let length = Int(headers["content-length"] ?? "0") ?? 0
            guard length >= 0, length <= bodyLimit else { fail(413); return .failed }
            let bodyStart = end.upperBound
            guard buffer.endIndex - bodyStart >= length else { return .needMore }
            let body = buffer[bodyStart..<(bodyStart + length)]
            buffer = Data(buffer[(bodyStart + length)...])
            let keepAlive = headers["connection"]?.lowercased() != "close" && parts[2] == "HTTP/1.1"
            let request = DAVRequest(method: String(parts[0]), target: target,
                                     headers: headers, body: Data(body))
            return .request(request, keepAlive: keepAlive)
        }

        // MARK: Uploads to disk

        /// A file's bytes, written to a spool file as they arrive: a length
        /// is required (no chunked bodies), and whatever of the body came with
        /// the headers is written first.
        private func startSpool(method: String, target: String, headers: [String: String],
                                bodyStart: Data.Index, maxBytes: Int64, keepAlive: Bool) -> Parsed {
            if headers["transfer-encoding"] != nil { fail(411); return .failed }
            guard let length = Int64(headers["content-length"] ?? ""), length >= 0 else { fail(411); return .failed }
            guard length <= maxBytes else { fail(413); return .failed }
            let url = Self.spoolDirectory.appendingPathComponent(UUID().uuidString)
            guard FileManager.default.createFile(atPath: url.path, contents: nil),
                  let handle = try? FileHandle(forWritingTo: url) else { fail(500); return .failed }
            let here = Int64(buffer.endIndex - bodyStart)
            let take = Int(min(here, length))
            do {
                try handle.write(contentsOf: buffer[bodyStart..<(bodyStart + take)])
            } catch {
                try? handle.close()
                try? FileManager.default.removeItem(at: url)
                fail(500); return .failed
            }
            buffer = Data(buffer[(bodyStart + take)...])
            spool = Spool(url: url, handle: handle, remaining: length - Int64(take), method: method,
                          target: target, headers: headers, keepAlive: keepAlive)
            spooling = WorkActivity.app.begin(.uploads)
            return finishSpoolIfDone() ?? .needMore
        }

        /// The request, once the whole body is on disk. From here the upload
        /// queue has the file, and its own summary holds Onyx awake.
        private func finishSpoolIfDone() -> Parsed? {
            guard let done = spool, done.remaining == 0 else { return nil }
            spool = nil
            spooling?.end()
            spooling = nil
            try? done.handle.close()
            let request = DAVRequest(method: done.method, target: done.target, headers: done.headers, bodyFile: done.url)
            return .request(request, keepAlive: done.keepAlive)
        }

        /// More of an upload's body: to the file, the rest (a pipelined next
        /// request) to the buffer. Each piece buys another `uploadIdle`.
        private func receiveSpooled() {
            setDeadline(Self.uploadIdle)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 1024 * 1024) { [self] data, _, complete, error in
                guard var current = spool else { return }
                if let data, !data.isEmpty {
                    let take = Int(min(Int64(data.count), current.remaining))
                    do {
                        try current.handle.write(contentsOf: data.prefix(take))
                    } catch {
                        abandonSpool()
                        fail(507); return
                    }
                    current.remaining -= Int64(take)
                    spool = current
                    if take < data.count { buffer.append(data.dropFirst(take)) }
                }
                if let parsed = finishSpoolIfDone(), case let .request(request, keepAlive) = parsed {
                    clearDeadline()
                    requestStarted = false
                    handle((request, keepAlive))
                    return
                }
                if error != nil || (complete && (data?.isEmpty ?? true)) {
                    abandonSpool()
                    connection.cancel(); return
                }
                receiveSpooled()
            }
        }

        /// The connection went before the body was whole: nothing keeps it.
        private func abandonSpool() {
            guard let gone = spool else { return }
            spool = nil
            spooling?.end()
            spooling = nil
            try? gone.handle.close()
            try? FileManager.default.removeItem(at: gone.url)
        }

        private func handle(_ parsed: (DAVRequest, keepAlive: Bool)) {
            let (request, keepAlive) = parsed
            // onyxfs, answered off this queue like any route. A `changes`
            // long-poll waits in its task — no thread held, nothing else on
            // this connection or any other kept waiting — and no deadline
            // runs meanwhile (see idleTimeout).
            if FSBridge.handles(request.target) {
                let fs = self.fs
                Task {
                    let response = await fs.respond(to: request)
                    queue.async { [self] in send(response, keepAlive: keepAlive) }
                }
                return
            }
            // Routed by the first segment. The target goes on whole: the
            // responder strips its own prefix (hrefPrefix), and a request
            // outside it is its 404 to give.
            let target = request.target
            let pathEnd = target.firstIndex(of: "?") ?? target.endIndex
            let trimmed = target[..<pathEnd].drop(while: { $0 == "/" })
            let segment = trimmed.split(separator: "/", maxSplits: 1).first.map(String.init) ?? ""

            guard let server, let responder = server.responder(for: segment) else {
                send(DAVResponse(status: 404, headers: [("Content-Length", "0")], body: .empty), keepAlive: keepAlive)
                return
            }
            Task {
                let response = await responder.respond(to: request)
                queue.async { [self] in send(response, keepAlive: keepAlive) }
            }
        }

        private func send(_ response: DAVResponse, keepAlive: Bool) {
            clearDeadline()
            // A header that would end the header block early — CR, LF or NUL
            // in a name or a value — is never written, whatever put it there:
            // the client would take the rest for body, or for the answer to
            // its next request. DAVResponder only sends well-formed values;
            // this is the wire's own guarantee, for anything that gets past.
            if response.headers.contains(where: { Self.breaksHeader($0.0) || Self.breaksHeader($0.1) }) {
                buffer.removeAll()
                send(DAVResponse(status: 500, headers: [("Content-Length", "0")], body: .empty), keepAlive: false)
                return
            }
            var head = "HTTP/1.1 \(response.status) \(Self.reason(response.status))\r\n"
            var hasLength = false
            for (name, value) in response.headers {
                if name.lowercased() == "content-length" { hasLength = true }
                head += "\(name): \(value)\r\n"
            }
            if !hasLength {
                let length: Int64
                switch response.body {
                case .empty: length = 0
                case let .data(d): length = Int64(d.count)
                case let .file(_, _, n): length = n
                }
                head += "Content-Length: \(length)\r\n"
            }
            head += keepAlive ? "Connection: keep-alive\r\n\r\n" : "Connection: close\r\n\r\n"

            let finish: @Sendable (NWError?) -> Void = { [self] error in
                if error != nil || !keepAlive { connection.cancel(); return }
                readNext()
            }
            switch response.body {
            case .empty:
                connection.send(content: Data(head.utf8), completion: .contentProcessed(finish))
            case let .data(body):
                connection.send(content: Data(head.utf8) + body, completion: .contentProcessed(finish))
            case let .file(url, offset, length):
                connection.send(content: Data(head.utf8), completion: .contentProcessed { [self] error in
                    if let error { finish(error); return }
                    streamFile(url, offset: offset, remaining: length, finish: finish)
                })
            }
        }

        /// A pinned file's bytes, a quarter megabyte at a time, each piece sent
        /// only once the one before it has gone — so a multi-gigabyte file never
        /// sits in memory.
        private func streamFile(_ url: URL, offset: Int64, remaining: Int64,
                                finish: @escaping @Sendable (NWError?) -> Void) {
            guard remaining > 0 else { finish(nil); return }
            guard let handle = try? FileHandle(forReadingFrom: url) else { connection.cancel(); return }
            defer { try? handle.close() }
            do {
                try handle.seek(toOffset: UInt64(offset))
                let chunk = try handle.read(upToCount: Int(min(remaining, 256 * 1024))) ?? Data()
                guard !chunk.isEmpty else { connection.cancel(); return }
                connection.send(content: chunk, completion: .contentProcessed { [self] error in
                    if let error { finish(error); return }
                    streamFile(url, offset: offset + Int64(chunk.count), remaining: remaining - Int64(chunk.count), finish: finish)
                })
            } catch {
                connection.cancel()
            }
        }

        static func breaksHeader(_ s: String) -> Bool {
            s.utf8.contains { $0 == UInt8(ascii: "\r") || $0 == UInt8(ascii: "\n") || $0 == 0 }
        }

        /// Close the connection if nothing clears this first. Only the latest
        /// deadline counts.
        private func setDeadline(_ seconds: TimeInterval) {
            deadline += 1
            let set = deadline
            queue.asyncAfter(deadline: .now() + seconds) { [weak self] in
                guard let self, self.deadline == set else { return }
                self.connection.cancel()
            }
        }

        private func clearDeadline() { deadline += 1 }

        /// Answer with an error and close: after a request that could not be
        /// read, where the next one starts is unknowable.
        private func fail(_ status: Int) {
            fail(DAVResponse(status: status, headers: [("Content-Length", "0")], body: .empty))
        }

        private func fail(_ response: DAVResponse) {
            buffer.removeAll()
            send(response, keepAlive: false)
        }

        static func reason(_ status: Int) -> String {
            switch status {
            case 200: return "OK"
            case 206: return "Partial Content"
            case 207: return "Multi-Status"
            case 302: return "Found"
            case 307: return "Temporary Redirect"
            case 400: return "Bad Request"
            case 401: return "Unauthorized"
            case 403: return "Forbidden"
            case 404: return "Not Found"
            case 405: return "Method Not Allowed"
            case 409: return "Conflict"
            case 411: return "Length Required"
            case 413: return "Payload Too Large"
            case 416: return "Range Not Satisfiable"
            case 500: return "Internal Server Error"
            case 503: return "Service Unavailable"
            case 507: return "Insufficient Storage"
            default: return "Status"
            }
        }
    }
}
