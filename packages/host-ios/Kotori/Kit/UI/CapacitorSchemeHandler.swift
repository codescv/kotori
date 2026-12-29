import Foundation
import WebKit

/// `capacitor://localhost` handler: bundled `www` assets, local sandbox files with HTTP Range
/// support (`/_capacitor_file_…`, `.mkv` remuxed to `.mp4` by `MatroskaRemuxer`), and the CORS-free native HTTP proxy used by
/// `native-bridge.js` for GET/HEAD/OPTIONS `fetch`/XHR (`/_capacitor_http_interceptor_?u=…`).
@MainActor
public final class CapacitorSchemeHandler: NSObject, WKURLSchemeHandler {
  public var assets: CapacitorWebAssetResolver
  public let dataRoot: URL?
  private let proxyStreamer: ProxyStreamer
  private let proxySession: URLSession
  private var active: Set<ObjectIdentifier> = []
  private var proxyTasks: [ObjectIdentifier: URLSessionTask] = [:]
  private let ioQueue = DispatchQueue(
    label: "kotori.capacitor.scheme.io", qos: .userInitiated, attributes: .concurrent)
  /// Bytes per `didReceive` chunk when streaming local files.
  nonisolated static let chunkSize = 512 * 1024

  public init(assets: CapacitorWebAssetResolver, dataRoot: URL? = nil) {
    self.assets = assets
    self.dataRoot = dataRoot?.standardizedFileURL
    let config = URLSessionConfiguration.default
    config.timeoutIntervalForRequest = 60
    config.httpCookieStorage = .shared
    let streamer = ProxyStreamer()
    self.proxyStreamer = streamer
    self.proxySession = URLSession(configuration: config, delegate: streamer, delegateQueue: nil)
    super.init()
  }

  public func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
    let id = ObjectIdentifier(urlSchemeTask)
    active.insert(id)
    guard let url = urlSchemeTask.request.url else {
      respondError(urlSchemeTask, status: 400, message: "Bad Request")
      return
    }
    switch CapacitorRoute.resolve(url) {
    case .asset(let path):
      serveAsset(urlSchemeTask, url: url, path: path)
    case .file(let path):
      serveFile(urlSchemeTask, url: url, path: path)
    case .httpProxy(let target):
      proxy(urlSchemeTask, target: target)
    case .invalid(let reason):
      respondError(urlSchemeTask, status: 400, message: reason)
    }
  }

  public func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {
    let id = ObjectIdentifier(urlSchemeTask)
    active.remove(id)
    proxyTasks.removeValue(forKey: id)?.cancel()
  }

  // MARK: - Common response helpers (main actor; no-ops once WebKit stopped the task)

  private func isActive(_ task: any WKURLSchemeTask) -> Bool {
    active.contains(ObjectIdentifier(task))
  }

  private func finish(_ task: any WKURLSchemeTask) {
    guard isActive(task) else { return }
    active.remove(ObjectIdentifier(task))
    task.didFinish()
  }

  private func send(
    _ task: any WKURLSchemeTask, url: URL, status: Int, headers: [String: String], body: Data?
  ) {
    guard isActive(task) else { return }
    var fields = headers
    fields["Access-Control-Allow-Origin"] = "*"
    if let body, fields["Content-Length"] == nil { fields["Content-Length"] = String(body.count) }
    let response = HTTPURLResponse(
      url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: fields)!
    task.didReceive(response)
    if let body, !body.isEmpty { task.didReceive(body) }
    finish(task)
  }

  private func respondError(_ task: any WKURLSchemeTask, status: Int, message: String) {
    let url = task.request.url ?? URL(string: CapacitorServer.serverURL)!
    send(
      task, url: url, status: status, headers: ["Content-Type": "text/plain; charset=utf-8"],
      body: Data(message.utf8))
  }

  // MARK: - Bundled assets

  private func serveAsset(_ task: any WKURLSchemeTask, url: URL, path: String) {
    // `native-bridge.js` is injected strictly from the signed App Bundle by `CapacitorBridge`
    // and must never be served from a mutable web asset root or flat fallback bundle.
    if (path as NSString).lastPathComponent.lowercased() == "native-bridge.js" {
      respondError(task, status: 404, message: "Not Found: \(path)")
      return
    }
    guard let fileURL = assets.resolve(path),
      fileURL.lastPathComponent.lowercased() != "native-bridge.js"
    else {
      respondError(task, status: 404, message: "Not Found: \(path)")
      return
    }
    let box = UncheckedBox(task)
    ioQueue.async { [weak self] in
      let data = try? Data(contentsOf: fileURL, options: .mappedIfSafe)
      DispatchQueue.main.async {
        guard let self else { return }
        guard let data else {
          self.respondError(box.value, status: 500, message: "Unreadable asset: \(path)")
          return
        }
        self.send(
          box.value, url: url, status: 200,
          headers: [
            "Content-Type": CapacitorMIME.type(forPath: fileURL.path),
            "Cache-Control": "no-cache",
          ], body: data)
      }
    }
  }

  // MARK: - Local files with Range support

  /// Validates and canonicalizes a `/_capacitor_file_` path against allowed roots (`dataRoot`,
  /// Caches, temporary directory), failing closed when `dataRoot` is unconfigured and
  /// unconditionally rejecting traversal syntax, `VibeOTA`, and `Library/Preferences`.
  public func resolveAllowedServedFilePath(_ path: String) -> String? {
    guard let dataRoot else { return nil }
    guard !path.isEmpty, path.hasPrefix("/"),
      !path.contains("\0"), !path.contains("\\"),
      !path.split(separator: "/").contains(".."),
      !CapacitorFilesystem.hasUnsafePathSyntax(path)
    else {
      return nil
    }
    let rebased = CapacitorPath.resolveServedFilePath(path, dataRoot: dataRoot)
    guard !rebased.contains("\0"), !rebased.contains("\\"),
      !rebased.split(separator: "/").contains(".."),
      !CapacitorFilesystem.hasUnsafePathSyntax(rebased)
    else {
      return nil
    }
    return CapacitorFilesystem.isAllowedServedPath(rebased, dataRoot: dataRoot)
  }

  private func serveFile(_ task: any WKURLSchemeTask, url: URL, path: String) {
    guard let canonicalPath = resolveAllowedServedFilePath(path) else {
      respondError(task, status: 403, message: "Forbidden")
      return
    }
    let fm = FileManager.default
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: canonicalPath, isDirectory: &isDir), !isDir.boolValue else {
      respondError(task, status: 404, message: "Not Found")
      return
    }
    guard (canonicalPath as NSString).pathExtension.lowercased() == "mkv" else {
      streamFile(
        task, url: url, path: canonicalPath, mimeType: CapacitorMIME.type(forPath: canonicalPath))
      return
    }
    // AVFoundation cannot play Matroska: remux (cached) to `.mp4` off the main thread.
    let box = UncheckedBox(task)
    ioQueue.async { [weak self] in
      let mp4 = try? MatroskaRemuxer.shared.remuxIfNeeded(at: URL(fileURLWithPath: canonicalPath))
      DispatchQueue.main.async {
        guard let self else { return }
        if let mp4 {
          self.streamFile(box.value, url: url, path: mp4.path, mimeType: "video/mp4")
        } else {
          self.streamFile(
            box.value, url: url, path: canonicalPath,
            mimeType: CapacitorMIME.type(forPath: canonicalPath))
        }
      }
    }
  }

  /// Streams a local file with HTTP Range support.
  private func streamFile(_ task: any WKURLSchemeTask, url: URL, path: String, mimeType: String) {
    let fm = FileManager.default
    guard isActive(task) else { return }
    let size = ((try? fm.attributesOfItem(atPath: path))?[.size] as? NSNumber)?.int64Value ?? 0
    let method = (task.request.httpMethod ?? "GET").uppercased()
    let rangeHeader = task.request.value(forHTTPHeaderField: "Range")
    var headers: [String: String] = [
      "Content-Type": mimeType,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
    ]
    let start: Int64
    let length: Int64
    let status: Int
    switch CapacitorRangeRequest.parse(rangeHeader, fileSize: size) {
    case .full:
      start = 0
      length = size
      status = 200
    case .partial(let range):
      start = range.start
      length = range.length
      status = 206
      headers["Content-Range"] = "bytes \(range.start)-\(range.end)/\(size)"
    case .unsatisfiable:
      send(
        task, url: url, status: 416,
        headers: ["Content-Range": "bytes */\(size)", "Content-Length": "0"], body: nil)
      return
    }
    headers["Content-Length"] = String(length)
    guard let handle = FileHandle(forReadingAtPath: path) else {
      respondError(task, status: 403, message: "Forbidden")
      return
    }
    guard isActive(task) else {
      try? handle.close()
      return
    }
    headers["Access-Control-Allow-Origin"] = "*"
    task.didReceive(
      HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
    )
    if method == "HEAD" || length == 0 {
      try? handle.close()
      finish(task)
      return
    }
    let box = UncheckedBox(task)
    let handleBox = UncheckedBox(handle)
    ioQueue.async { [weak self] in
      let handle = handleBox.value
      defer { try? handle.close() }
      do {
        try handle.seek(toOffset: UInt64(start))
      } catch {
        DispatchQueue.main.async { self?.finish(box.value) }
        return
      }
      var remaining = length
      while remaining > 0 {
        let count = Int(min(Int64(CapacitorSchemeHandler.chunkSize), remaining))
        let chunk = (try? handle.read(upToCount: count)) ?? nil
        guard let chunk, !chunk.isEmpty else { break }
        remaining -= Int64(chunk.count)
        var keepGoing = true
        DispatchQueue.main.sync {
          MainActor.assumeIsolated {
            guard let self, self.isActive(box.value) else {
              keepGoing = false
              return
            }
            box.value.didReceive(chunk)
          }
        }
        if !keepGoing { return }
      }
      DispatchQueue.main.async { self?.finish(box.value) }
    }
  }

  // MARK: - HTTP proxy (CapacitorHttp GET/HEAD/OPTIONS interceptor)

  /// Headers never forwarded upstream.
  static let droppedRequestHeaders: Set<String> = [
    "host", "origin", "referer", "content-length", "connection",
  ]
  /// Upstream headers that no longer describe the (decoded, re-framed) body.
  static let droppedResponseHeaders: Set<String> = [
    "content-encoding", "content-length", "transfer-encoding", "connection",
    "access-control-allow-origin", "access-control-allow-credentials",
  ]

  /// The upstream `URLRequest` for an intercepted WebView request.
  public static func makeProxyRequest(from original: URLRequest, target: URL) -> URLRequest {
    var request = URLRequest(url: target)
    request.httpMethod = original.httpMethod ?? "GET"
    request.timeoutInterval = 60
    for (key, value) in original.allHTTPHeaderFields ?? [:]
    where !droppedRequestHeaders.contains(key.lowercased()) {
      if key.lowercased() == "x-cap-user-agent" {
        request.setValue(value, forHTTPHeaderField: "User-Agent")
      } else {
        request.setValue(value, forHTTPHeaderField: key)
      }
    }
    request.httpBody = original.httpBody
    return request
  }

  /// Response headers returned to the WebView for a proxied upstream response. With
  /// `bodyLength == nil` (streaming) the upstream `Content-Length` is kept unless the body was
  /// content-encoded (URLSession hands us the decoded bytes).
  public static func proxyResponseHeaders(_ upstream: HTTPURLResponse, bodyLength: Int?) -> [String:
    String]
  {
    var headers: [String: String] = [:]
    var upstreamLength: String?
    var encoded = false
    for (key, value) in upstream.allHeaderFields {
      let name = String(describing: key)
      let lower = name.lowercased()
      if lower == "content-length" { upstreamLength = String(describing: value) }
      if lower == "content-encoding", String(describing: value).lowercased() != "identity" {
        encoded = true
      }
      if droppedResponseHeaders.contains(lower) { continue }
      headers[name] = String(describing: value)
    }
    if let bodyLength {
      headers["Content-Length"] = String(bodyLength)
    } else if let upstreamLength, !encoded {
      headers["Content-Length"] = upstreamLength
    }
    headers["Access-Control-Allow-Origin"] = "*"
    headers["Access-Control-Allow-Headers"] = "*"
    headers["Access-Control-Allow-Methods"] = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS"
    headers["Access-Control-Expose-Headers"] = "*"
    return headers
  }

  /// Streams the upstream response into the scheme task as it arrives (no full buffering), so
  /// large patched `fetch` GETs (resumed downloads, archives) keep memory flat and show progress.
  private func proxy(_ task: any WKURLSchemeTask, target: URL) {
    let request = CapacitorSchemeHandler.makeProxyRequest(from: task.request, target: target)
    let url = task.request.url ?? target
    let id = ObjectIdentifier(task)
    let box = UncheckedBox(task)
    let isHead = (request.httpMethod ?? "GET").uppercased() == "HEAD"
    let dataTask = proxySession.dataTask(with: request)
    proxyStreamer.register(
      dataTask,
      onResponse: { [weak self] response in
        guard let self, self.isActive(box.value) else { return false }
        let headers = CapacitorSchemeHandler.proxyResponseHeaders(response, bodyLength: nil)
        box.value.didReceive(
          HTTPURLResponse(
            url: url, statusCode: response.statusCode, httpVersion: "HTTP/1.1",
            headerFields: headers)!)
        return !isHead
      },
      onData: { [weak self] data in
        guard let self, self.isActive(box.value) else { return false }
        box.value.didReceive(data)
        return true
      },
      onComplete: { [weak self] error, receivedResponse in
        guard let self else { return }
        self.proxyTasks.removeValue(forKey: id)
        let task = box.value
        guard self.isActive(task) else { return }
        if let error, (error as NSError).code != NSURLErrorCancelled {
          if receivedResponse {
            self.active.remove(id)
            task.didFailWithError(error)
          } else {
            self.respondError(
              task, status: 502, message: "Bad Gateway: \(error.localizedDescription)")
          }
          return
        }
        self.finish(task)
      })
    proxyTasks[id] = dataTask
    dataTask.resume()
  }
}

/// `URLSessionDataDelegate` fan-out for proxied requests; callbacks hop to the main actor.
final class ProxyStreamer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  struct Handlers {
    /// Returns whether body chunks should be forwarded.
    let onResponse: @MainActor (HTTPURLResponse) -> Bool
    /// Returns `false` to cancel the upstream task (WebKit stopped the request).
    let onData: @MainActor (Data) -> Bool
    let onComplete: @MainActor (Error?, Bool) -> Void
    var forwardBody = true
    var receivedResponse = false
  }

  private let lock = NSLock()
  private var handlers: [Int: Handlers] = [:]

  func register(
    _ task: URLSessionTask, onResponse: @escaping @MainActor (HTTPURLResponse) -> Bool,
    onData: @escaping @MainActor (Data) -> Bool,
    onComplete: @escaping @MainActor (Error?, Bool) -> Void
  ) {
    lock.lock()
    handlers[task.taskIdentifier] = Handlers(
      onResponse: onResponse, onData: onData, onComplete: onComplete)
    lock.unlock()
  }

  private func handler(_ task: URLSessionTask) -> Handlers? {
    lock.lock()
    defer { lock.unlock() }
    return handlers[task.taskIdentifier]
  }

  private func update(_ task: URLSessionTask, _ body: (inout Handlers) -> Void) {
    lock.lock()
    if var h = handlers[task.taskIdentifier] {
      body(&h)
      handlers[task.taskIdentifier] = h
    }
    lock.unlock()
  }

  func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    guard let h = handler(dataTask), let http = response as? HTTPURLResponse else {
      completionHandler(.cancel)
      return
    }
    // Deliver headers synchronously so WebKit sees them before any body chunk.
    let forward = DispatchQueue.main.sync { MainActor.assumeIsolated { h.onResponse(http) } }
    update(dataTask) {
      $0.forwardBody = forward
      $0.receivedResponse = true
    }
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard let h = handler(dataTask), h.forwardBody else { return }
    let box = UncheckedBox(data)
    let keep = DispatchQueue.main.sync { MainActor.assumeIsolated { h.onData(box.value) } }
    if !keep { dataTask.cancel() }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    lock.lock()
    let h = handlers.removeValue(forKey: task.taskIdentifier)
    lock.unlock()
    guard let h else { return }
    let errorBox = UncheckedBox(error)
    DispatchQueue.main.async {
      MainActor.assumeIsolated { h.onComplete(errorBox.value, h.receivedResponse) }
    }
  }
}
