import Foundation

#if canImport(Darwin)
  import Darwin
#elseif canImport(Glibc)
  import Glibc
#endif

/// Loopback HTTP/1.1 server for local media (`http://127.0.0.1:<port>/_capacitor_file_<path>`).
///
/// `WKWebView`'s `<video>` hands playback to an out-of-process `AVPlayer`, which does not reliably
/// stream from custom `WKURLSchemeHandler` schemes (`capacitor://`). Plain loopback HTTP with
/// `Range` support plays natively and seeks instantly. Matroska files are remuxed on demand by
/// `MatroskaRemuxer` and served as `video/mp4`. POSIX sockets on a blocking accept thread keep it
/// independent of `Network.framework` entitlements and behave the same on device and Simulator.
public final class LocalMediaServer: @unchecked Sendable {
  public static let shared = LocalMediaServer()

  /// Extensions served (everything else is 403, so the port cannot read arbitrary app files).
  public static let mediaExtensions: Set<String> = [
    "mkv", "mp4", "m4v", "mov", "webm", "mp3", "m4a", "aac", "wav", "flac", "ogg", "opus",
  ]
  /// Bytes per `send` when streaming.
  public static let chunkSize = 64 * 1024

  public let remuxer: MatroskaRemuxer

  private let lock = NSLock()
  private var _allowedRoots: [String]
  private var _dataRoot: URL?
  private var listenFD: Int32 = -1
  private var boundPort: UInt16 = 0
  private var running = false
  private let connections = DispatchQueue(
    label: "kotori.media.server.connection", qos: .userInitiated, attributes: .concurrent)

  /// Absolute path roots permitted to be served (empty = fail closed). Synchronized across
  /// connection worker threads.
  public var allowedRoots: [String] {
    get { lock.withLock { _allowedRoots } }
    set { lock.withLock { _allowedRoots = newValue } }
  }

  /// Active data root used for stale-container rebasing and protected `VibeOTA` checks.
  public var dataRoot: URL? {
    get { lock.withLock { _dataRoot } }
    set { lock.withLock { _dataRoot = newValue?.standardizedFileURL } }
  }

  /// Configures canonical sandbox roots (`{dataRoot, Caches, tmp}`) atomically.
  public func configureSandboxRoots(dataRoot: URL) {
    let stdRoot = dataRoot.standardizedFileURL
    let roots = CapacitorFilesystem.allowedSandboxRoots(dataRoot: stdRoot).map(\.path)
    lock.withLock {
      _dataRoot = stdRoot
      _allowedRoots = roots
    }
  }

  public init(
    remuxer: MatroskaRemuxer = .shared, allowedRoots: [String]? = nil, dataRoot: URL? = nil
  ) {
    self.remuxer = remuxer
    self._dataRoot = dataRoot?.standardizedFileURL
    if let allowedRoots {
      self._allowedRoots = allowedRoots
    } else if let dataRoot {
      self._allowedRoots = CapacitorFilesystem.allowedSandboxRoots(dataRoot: dataRoot).map(\.path)
    } else {
      self._allowedRoots = []
    }
  }

  deinit { stop() }

  /// Listening port (0 when stopped).
  public var port: UInt16 { lock.withLock { running ? boundPort : 0 } }

  /// `http://127.0.0.1:<port>` while running.
  public var baseURLString: String? {
    let p = port
    return p == 0 ? nil : "http://127.0.0.1:\(p)"
  }

  /// URL for a local file path (percent-encoded), or `nil` while stopped. Matroska files get
  /// the `.kotori.mp4` alias suffix (same as `convertFileSrc`) since they are served as MP4.
  public func url(forFilePath path: String) -> URL? {
    guard let base = baseURLString else { return nil }
    var allowed = CharacterSet.urlPathAllowed
    allowed.remove(charactersIn: "%?#;")
    var target = path
    if (path as NSString).pathExtension.lowercased() == "mkv" {
      target += CapacitorPath.mp4AliasSuffix
    }
    let encoded = target.addingPercentEncoding(withAllowedCharacters: allowed) ?? target
    return URL(string: base + CapacitorServer.filePrefix + encoded)
  }

  /// Starts listening on `127.0.0.1:<port>` (0 = ephemeral). Idempotent.
  @discardableResult
  public func start(port requested: UInt16 = 0) throws -> UInt16 {
    lock.lock()
    defer { lock.unlock() }
    if running { return boundPort }
    let (fd, port) = try LocalMediaServer.listen(port: requested == 0 ? boundPort : requested)
    listenFD = fd
    boundPort = port
    running = true
    let thread = Thread { [weak self] in self?.acceptLoop(fd) }
    thread.name = "kotori.media.server.accept"
    thread.qualityOfService = .userInitiated
    thread.start()
    return port
  }

  /// Starts the shared server if needed and returns its base URL (nil if the socket failed).
  public func startIfNeeded() -> String? {
    _ = try? start()
    return baseURLString
  }

  public func stop() {
    lock.lock()
    let fd = listenFD
    listenFD = -1
    running = false
    lock.unlock()
    if fd >= 0 {
      _ = shutdown(fd, Int32(SHUT_RDWR))
      _ = close(fd)
    }
  }

  // MARK: - Sockets

  private static func listen(port: UInt16) throws -> (Int32, UInt16) {
    func bindTo(_ port: UInt16) throws -> (Int32, UInt16) {
      #if canImport(Darwin)
        let fd = socket(AF_INET, SOCK_STREAM, 0)
      #else
        let fd = socket(AF_INET, Int32(SOCK_STREAM.rawValue), 0)
      #endif
      guard fd >= 0 else { throw MatroskaError.io("socket() failed: \(errno)") }
      var yes: Int32 = 1
      _ = setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
      var addr = sockaddr_in()
      #if canImport(Darwin)
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
      #endif
      addr.sin_family = sa_family_t(AF_INET)
      addr.sin_port = port.bigEndian
      addr.sin_addr.s_addr = inet_addr("127.0.0.1")
      let bound = withUnsafePointer(to: &addr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
          bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
        }
      }
      guard bound == 0, Glue.listen(fd, 64) == 0 else {
        let e = errno
        _ = close(fd)
        throw MatroskaError.io("bind/listen 127.0.0.1:\(port) failed: \(e)")
      }
      var actual = sockaddr_in()
      var len = socklen_t(MemoryLayout<sockaddr_in>.size)
      _ = withUnsafeMutablePointer(to: &actual) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) }
      }
      return (fd, UInt16(bigEndian: actual.sin_port))
    }
    if port != 0, let result = try? bindTo(port) { return result }
    return try bindTo(0)
  }

  private func acceptLoop(_ initialFD: Int32) {
    var fd = initialFD
    var failures = 0
    while true {
      let client = accept(fd, nil, nil)
      if client < 0 {
        let e = errno
        let stillRunning = lock.withLock { running && listenFD == fd }
        if !stillRunning { return }
        if e == EINTR { continue }
        // The listening socket can be torn down while the app is suspended: re-bind the same
        // port so URLs already handed to the page keep working.
        failures += 1
        Thread.sleep(forTimeInterval: min(2, 0.05 * Double(failures)))
        let port = lock.withLock { boundPort }
        guard let (newFD, newPort) = try? LocalMediaServer.listen(port: port) else { continue }
        lock.lock()
        if !running {
          lock.unlock()
          _ = close(newFD)
          return
        }
        _ = close(fd)
        listenFD = newFD
        boundPort = newPort
        lock.unlock()
        fd = newFD
        continue
      }
      failures = 0
      var yes: Int32 = 1
      #if canImport(Darwin)
        _ = setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))
      #endif
      _ = setsockopt(
        client, Int32(IPPROTO_TCP), TCP_NODELAY, &yes, socklen_t(MemoryLayout<Int32>.size))
      var timeout = timeval(tv_sec: 60, tv_usec: 0)
      _ = setsockopt(
        client, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
      connections.async { [weak self] in
        self?.serve(client)
        _ = close(client)
      }
    }
  }

  private func sendAll(_ fd: Int32, _ data: Data) -> Bool {
    data.withUnsafeBytes { raw -> Bool in
      guard var p = raw.baseAddress else { return true }
      var remaining = raw.count
      while remaining > 0 {
        #if canImport(Darwin)
          let n = send(fd, p, remaining, 0)
        #else
          let n = send(fd, p, remaining, Int32(MSG_NOSIGNAL))
        #endif
        if n < 0 {
          if errno == EINTR { continue }
          return false
        }
        if n == 0 { return false }
        remaining -= n
        p = p.advanced(by: n)
      }
      return true
    }
  }

  // MARK: - HTTP

  struct Request {
    var method: String
    var target: String
    var version: String
    var headers: [String: String]

    func header(_ name: String) -> String? { headers[name.lowercased()] }

    var keepAlive: Bool {
      let connection = header("connection")?.lowercased() ?? ""
      if version == "HTTP/1.0" { return connection.contains("keep-alive") }
      return !connection.contains("close")
    }
  }

  /// Parses one request head (`\r\n\r\n` terminated, without the terminator).
  static func parseRequest(_ head: String) -> Request? {
    let lines = head.components(separatedBy: "\r\n")
    let parts = lines.first?.split(separator: " ", omittingEmptySubsequences: true) ?? []
    guard parts.count >= 2 else { return nil }
    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
      guard let colon = line.firstIndex(of: ":") else { continue }
      let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
      let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      headers[name] = value
    }
    return Request(
      method: String(parts[0]).uppercased(), target: String(parts[1]),
      version: parts.count > 2 ? String(parts[2]) : "HTTP/1.1", headers: headers)
  }

  /// Local path for a request target (`/_capacitor_file_<percent-encoded path>[?query]`).
  /// `…/ep.mkv.kotori.mp4` (the `.mp4`-extension alias `convertFileSrc` hands to `<video>`)
  /// resolves to `…/ep.mkv`, and paths recorded under an earlier app container (the data container
  /// UUID changes on every app update) are rebased onto the current one. Unconditionally rejects
  /// `\`, NUL, `..`, and `VibeOTA`.
  public static func filePath(forTarget target: String, dataRoot: URL? = nil) -> String? {
    var raw = target
    if let schemeEnd = raw.range(of: "://") {
      raw = String(raw[schemeEnd.upperBound...])
      raw = raw.firstIndex(of: "/").map { String(raw[$0...]) } ?? "/"
    }
    if let q = raw.firstIndex(where: { $0 == "?" || $0 == "#" }) { raw = String(raw[..<q]) }
    guard raw.hasPrefix(CapacitorServer.filePrefix) else { return nil }
    let decoded = CapacitorPath.lenientPercentDecode(
      String(raw.dropFirst(CapacitorServer.filePrefix.count)))
    guard decoded.hasPrefix("/"),
      !decoded.contains("\0"),
      !decoded.contains("\\"),
      !decoded.split(separator: "/").contains("..")
    else { return nil }
    let resolved = CapacitorPath.resolveServedFilePath(decoded, dataRoot: dataRoot)
    guard !resolved.contains("\0"),
      !resolved.contains("\\"),
      !resolved.split(separator: "/").contains(".."),
      !CapacitorFilesystem.isInsideVibeOTA(resolved, dataRoot: dataRoot)
    else { return nil }
    return resolved
  }

  private static func hasFilePrefix(_ target: String) -> Bool {
    var raw = target
    if let schemeEnd = raw.range(of: "://") {
      raw = String(raw[schemeEnd.upperBound...])
      raw = raw.firstIndex(of: "/").map { String(raw[$0...]) } ?? "/"
    }
    if let q = raw.firstIndex(where: { $0 == "?" || $0 == "#" }) { raw = String(raw[..<q]) }
    return raw.hasPrefix(CapacitorServer.filePrefix)
  }

  private func serve(_ fd: Int32) {
    var buffer = [UInt8]()
    var chunk = [UInt8](repeating: 0, count: 16 * 1024)
    let terminator: [UInt8] = [13, 10, 13, 10]
    while true {
      // Read one request head.
      var headEnd: Int?
      while headEnd == nil {
        if let r = LocalMediaServer.find(terminator, in: buffer) {
          headEnd = r
          break
        }
        if buffer.count > 64 * 1024 { return }
        let n = chunk.withUnsafeMutableBytes { recv(fd, $0.baseAddress, $0.count, 0) }
        if n < 0, errno == EINTR { continue }
        if n <= 0 { return }
        buffer.append(contentsOf: chunk[0..<n])
      }
      guard let end = headEnd else { return }
      let head = String(decoding: buffer[0..<end], as: UTF8.self)
      buffer.removeFirst(end + 4)
      guard let request = LocalMediaServer.parseRequest(head) else {
        _ = respond(fd, status: 400, headers: [:], body: Data("Bad Request".utf8), keepAlive: false)
        return
      }
      // Discard any request body.
      if let length = request.header("content-length").flatMap(Int.init), length > 0 {
        var toDrop = length
        let fromBuffer = min(toDrop, buffer.count)
        buffer.removeFirst(fromBuffer)
        toDrop -= fromBuffer
        while toDrop > 0 {
          let n = chunk.withUnsafeMutableBytes {
            recv(fd, $0.baseAddress, min($0.count, toDrop), 0)
          }
          if n <= 0 { return }
          toDrop -= n
        }
      }
      let keepAlive = request.keepAlive
      if !handle(request, fd: fd, keepAlive: keepAlive) || !keepAlive { return }
    }
  }

  static func find(_ needle: [UInt8], in haystack: [UInt8]) -> Int? {
    guard haystack.count >= needle.count else { return nil }
    var i = 0
    while i <= haystack.count - needle.count {
      if haystack[i] == needle[0], Array(haystack[i..<i + needle.count]) == needle { return i }
      i += 1
    }
    return nil
  }

  private static let reasons: [Int: String] = [
    200: "OK", 204: "No Content", 206: "Partial Content", 400: "Bad Request", 403: "Forbidden",
    404: "Not Found", 405: "Method Not Allowed", 416: "Range Not Satisfiable",
    500: "Internal Server Error",
  ]

  private static let corsHeaders: [String: String] = [
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type",
  ]

  private func head(status: Int, headers: [String: String], keepAlive: Bool) -> Data {
    var fields = LocalMediaServer.corsHeaders
    for (k, v) in headers { fields[k] = v }
    fields["Connection"] = keepAlive ? "keep-alive" : "close"
    var text = "HTTP/1.1 \(status) \(LocalMediaServer.reasons[status] ?? "Unknown")\r\n"
    for (k, v) in fields.sorted(by: { $0.key < $1.key }) { text += "\(k): \(v)\r\n" }
    text += "\r\n"
    return Data(text.utf8)
  }

  @discardableResult
  private func respond(
    _ fd: Int32, status: Int, headers: [String: String], body: Data, keepAlive: Bool,
    isHead: Bool = false
  ) -> Bool {
    var fields = headers
    fields["Content-Length"] = String(body.count)
    if fields["Content-Type"] == nil, !body.isEmpty {
      fields["Content-Type"] = "text/plain; charset=utf-8"
    }
    var data = head(status: status, headers: fields, keepAlive: keepAlive)
    if !isHead { data.append(body) }
    return sendAll(fd, data)
  }

  private func resolveAllowedCanonicalPath(_ path: String) -> String? {
    let (roots, currentDataRoot) = lock.withLock { (_allowedRoots, _dataRoot) }
    guard !roots.isEmpty else { return nil }
    let rootURLs = roots.map { URL(fileURLWithPath: $0) }
    return CapacitorFilesystem.isAllowedServedPath(
      path, dataRoot: currentDataRoot, allowedRoots: rootURLs)
  }

  /// Handles one request; returns `false` when the connection must be closed.
  private func handle(_ request: Request, fd: Int32, keepAlive: Bool) -> Bool {
    let isHead = request.method == "HEAD"
    switch request.method {
    case "OPTIONS":
      return respond(
        fd, status: 204, headers: ["Access-Control-Max-Age": "86400"], body: Data(),
        keepAlive: keepAlive)
    case "GET", "HEAD":
      break
    default:
      return respond(
        fd, status: 405, headers: ["Allow": "GET, HEAD, OPTIONS"], body: Data(),
        keepAlive: keepAlive)
    }
    guard LocalMediaServer.hasFilePrefix(request.target) else {
      return respond(
        fd, status: 404, headers: [:], body: Data("Not Found".utf8), keepAlive: keepAlive,
        isHead: isHead)
    }
    let currentDataRoot = lock.withLock { _dataRoot }
    guard
      let path = LocalMediaServer.filePath(forTarget: request.target, dataRoot: currentDataRoot),
      let canonicalPath = resolveAllowedCanonicalPath(path)
    else {
      return respond(
        fd, status: 403, headers: [:], body: Data("Forbidden".utf8), keepAlive: keepAlive,
        isHead: isHead)
    }
    let ext = (canonicalPath as NSString).pathExtension.lowercased()
    guard LocalMediaServer.mediaExtensions.contains(ext) else {
      return respond(
        fd, status: 403, headers: [:], body: Data("Forbidden".utf8), keepAlive: keepAlive,
        isHead: isHead)
    }
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: canonicalPath, isDirectory: &isDir),
      !isDir.boolValue
    else {
      return respond(
        fd, status: 404, headers: [:], body: Data("Not Found".utf8), keepAlive: keepAlive,
        isHead: isHead)
    }
    var servedPath = canonicalPath
    var contentType = CapacitorMIME.type(forPath: canonicalPath)
    if ext == "mkv", let mp4 = try? remuxer.remuxIfNeeded(at: URL(fileURLWithPath: canonicalPath)) {
      servedPath = mp4.path
      contentType = "video/mp4"
    }
    return streamFile(
      fd, path: servedPath, contentType: contentType, range: request.header("range"),
      isHead: isHead, keepAlive: keepAlive)
  }

  private func streamFile(
    _ fd: Int32, path: String, contentType: String, range: String?, isHead: Bool, keepAlive: Bool
  ) -> Bool {
    let size =
      ((try? FileManager.default.attributesOfItem(atPath: path))?[.size] as? NSNumber)?
      .int64Value ?? 0
    var headers: [String: String] = [
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
    ]
    let start: Int64
    let length: Int64
    let status: Int
    switch CapacitorRangeRequest.parse(range, fileSize: size) {
    case .full:
      start = 0
      length = size
      status = 200
    case .partial(let r):
      start = r.start
      length = r.length
      status = 206
      headers["Content-Range"] = "bytes \(r.start)-\(r.end)/\(size)"
    case .unsatisfiable:
      return respond(
        fd, status: 416, headers: ["Content-Range": "bytes */\(size)"], body: Data(),
        keepAlive: keepAlive, isHead: isHead)
    }
    guard let handle = FileHandle(forReadingAtPath: path) else {
      return respond(
        fd, status: 403, headers: [:], body: Data("Forbidden".utf8), keepAlive: keepAlive,
        isHead: isHead)
    }
    defer { try? handle.close() }
    headers["Content-Length"] = String(length)
    guard sendAll(fd, head(status: status, headers: headers, keepAlive: keepAlive)) else {
      return false
    }
    if isHead || length == 0 { return true }
    do {
      try handle.seek(toOffset: UInt64(start))
    } catch {
      return false
    }
    var remaining = length
    while remaining > 0 {
      let count = Int(min(Int64(LocalMediaServer.chunkSize), remaining))
      guard let data = try? handle.read(upToCount: count), !data.isEmpty else { return false }
      guard sendAll(fd, data) else { return false }
      remaining -= Int64(data.count)
    }
    return true
  }
}

/// Disambiguates the POSIX `listen(2)` from `LocalMediaServer.listen(port:)`.
private enum Glue {
  static func listen(_ fd: Int32, _ backlog: Int32) -> Int32 {
    #if canImport(Darwin)
      return Darwin.listen(fd, backlog)
    #else
      return Glibc.listen(fd, backlog)
    #endif
  }
}
