import Foundation
import UIKit

/// `@capacitor/filesystem` 8 on iOS, backed by `CapacitorFilesystem` (`<ApplicationSupport>/KotoriData`).
@MainActor
public final class FilesystemPlugin: CapacitorPlugin {
  private final class DownloadSlot: @unchecked Sendable {
    var cancel: (@Sendable () -> Void)?
    var finished = false
    var cancelled = false
  }

  private final class ActiveDownloadRegistry: @unchecked Sendable {
    private let lock = NSLock()
    private var slots: [String: DownloadSlot] = [:]

    func begin(transferId: String) -> DownloadSlot {
      let slot = DownloadSlot()
      lock.lock()
      let previous = slots.updateValue(slot, forKey: transferId)
      previous?.cancelled = true
      let previousCancel = previous?.cancel
      previous?.cancel = nil
      lock.unlock()
      previousCancel?()
      return slot
    }

    func attachCancel(_ cancel: @escaping @Sendable () -> Void, to slot: DownloadSlot) {
      var cancelNow = false
      lock.lock()
      if slot.finished {
        // Already completed synchronously; discard cancel closure.
      } else if slot.cancelled {
        cancelNow = true
      } else {
        slot.cancel = cancel
      }
      lock.unlock()
      if cancelNow { cancel() }
    }

    func finish(transferId: String, slot: DownloadSlot) {
      lock.lock()
      slot.finished = true
      slot.cancel = nil
      if slots[transferId] === slot {
        slots.removeValue(forKey: transferId)
      }
      lock.unlock()
    }

    @discardableResult
    func cancel(transferId: String) -> Bool {
      lock.lock()
      let slot = slots.removeValue(forKey: transferId)
      slot?.cancelled = true
      let cancel = slot?.cancel
      slot?.cancel = nil
      lock.unlock()
      cancel?()
      return slot != nil
    }

    var activeCount: Int {
      lock.lock()
      defer { lock.unlock() }
      return slots.count
    }
  }

  public let filesystem: CapacitorFilesystem
  private let downloader: any CapacitorFileDownloading
  private let activeDownloads = ActiveDownloadRegistry()
  private let queue = DispatchQueue(label: "kotori.capacitor.filesystem", qos: .userInitiated)

  public var activeDownloadCount: Int { activeDownloads.activeCount }

  public init(
    filesystem: CapacitorFilesystem,
    downloader: any CapacitorFileDownloading = CapacitorDownloader()
  ) {
    self.filesystem = filesystem
    self.downloader = downloader
    super.init(pluginId: "Filesystem")
  }

  public override var promiseMethods: [String] {
    [
      "readFile", "readFileInChunks", "writeFile", "appendFile", "deleteFile", "mkdir", "rmdir",
      "readdir",
      "getUri", "stat", "rename", "copy", "downloadFile", "cancelDownload",
    ]
  }

  public override func permissions() -> [String: Any] { filesystem.permissions() }

  public override func handle(_ call: CapacitorPluginCall) {
    let fs = filesystem
    let options = UncheckedBox(call.options)
    switch call.methodName {
    case "readFile": call.runAsync(on: queue) { try fs.readFile(options.value) }
    case "writeFile": call.runAsync(on: queue) { try fs.writeFile(options.value) }
    case "appendFile":
      call.runAsync(on: queue) {
        try fs.appendFile(options.value); return [:]
      }
    case "deleteFile":
      call.runAsync(on: queue) {
        try fs.deleteFile(options.value); return [:]
      }
    case "mkdir":
      call.runAsync(on: queue) {
        try fs.mkdir(options.value); return [:]
      }
    case "rmdir":
      call.runAsync(on: queue) {
        try fs.rmdir(options.value); return [:]
      }
    case "readdir": call.runAsync(on: queue) { try fs.readdir(options.value) }
    case "getUri": call.runAsync(on: queue) { try fs.getUri(options.value) }
    case "stat": call.runAsync(on: queue) { try fs.stat(options.value) }
    case "rename":
      call.runAsync(on: queue) {
        try fs.rename(options.value); return [:]
      }
    case "copy": call.runAsync(on: queue) { try fs.copy(options.value) }
    case "downloadFile": downloadFile(call)
    case "cancelDownload": cancelDownload(call)
    default: call.unimplemented()
    }
  }

  private func cancelDownload(_ call: CapacitorPluginCall) {
    guard let transferId = call.string("transferId"), !transferId.isEmpty else {
      call.resolve(["cancelled": false])
      return
    }
    let cancelled = activeDownloads.cancel(transferId: transferId)
    call.resolve(["cancelled": cancelled])
  }

  private func downloadFile(_ call: CapacitorPluginCall) {
    let destination: URL
    do {
      destination = try filesystem.resolve(
        path: call.string("path"), directory: call.string("directory"))
    } catch {
      call.reject(error)
      return
    }
    guard let url = call.string("url") else {
      call.reject("url is required", code: "INVALID_URL")
      return
    }
    let transferId = call.string("transferId").flatMap { $0.isEmpty ? nil : $0 }
    var progress: CapacitorDownloader.Progress?
    if call.bool("progress") ?? false {
      progress = { [weak self] bytes, total in
        var data: [String: Any] = ["url": url, "bytes": bytes, "contentLength": total]
        if let transferId { data["transferId"] = transferId }
        self?.notifyListeners("progress", data: data)
      }
    }
    let registry = activeDownloads
    let slot = transferId.map { registry.begin(transferId: $0) }
    let cancel = downloader.download(
      call.options, to: destination, progress: progress,
      completion: { result in
        if let transferId, let slot {
          registry.finish(transferId: transferId, slot: slot)
        }
        switch result {
        case .success(let file):
          call.resolve(["path": file.path, "uri": CapacitorPath.fileURI(file)])
        case .failure(let error):
          VibeDiagnosticLog.shared.log("FS", "downloadFile failed: \(error.localizedDescription)")
          call.reject(error)
        }
      })
    if let slot {
      registry.attachCancel(cancel, to: slot)
    }
  }
}

/// Capacitor's built-in `CapacitorHttp` plugin (CORS-free native HTTP for patched fetch/XHR).
@MainActor
public final class CapacitorHttpPlugin: CapacitorPlugin {
  private let session: URLSession

  public init(session: URLSession = .shared) {
    self.session = session
    super.init(pluginId: "CapacitorHttp")
  }

  public override var promiseMethods: [String] {
    ["request", "get", "post", "put", "patch", "delete"]
  }

  public override func handle(_ call: CapacitorPluginCall) {
    let method: String
    switch call.methodName {
    case "request": method = (call.string("method") ?? "GET").uppercased()
    case "get", "post", "put", "patch", "delete": method = call.methodName.uppercased()
    default:
      call.unimplemented()
      return
    }
    var options = call.options
    options["method"] = method
    CapacitorHttpClient.perform(options, defaultMethod: method, session: session) { result in
      switch result {
      case .success(let response): call.resolve(response)
      case .failure(let error): call.reject(error)
      }
    }
  }
}

/// `CapacitorCookies` (disabled on iOS: `native-bridge.js` keeps the WebView's own cookie jar).
@MainActor
final class CapacitorCookiesPlugin: CapacitorPlugin {
  init() { super.init(pluginId: "CapacitorCookies") }
  override var promiseMethods: [String] {
    ["getCookies", "setCookie", "deleteCookie", "clearCookies", "clearAllCookies"]
  }
  override func handle(_ call: CapacitorPluginCall) {
    call.resolve()
  }
}

/// `@capacitor/app`: info, lifecycle events (`appStateChange`, `pause`, `resume`).
@MainActor
public final class AppPlugin: CapacitorPlugin {
  public static let appName = "Kotori"
  public static let defaultBundleId = "dev.kotori.app"
  public static let fallbackVersion = "0.1.53"
  public static let fallbackBuild = "54"
  private var observers: [NSObjectProtocol] = []

  public init() { super.init(pluginId: "App") }

  public override var promiseMethods: [String] {
    ["exitApp", "getInfo", "getLaunchUrl", "getState", "minimizeApp", "toggleBackButtonHandler"]
  }

  /// `{ name, id, build, version }`: Info.plist values of the Kotori app bundle (detected via
  /// its `KotoriSceneDelegate` scene manifest entry so any bundle ID works), or the fallback
  /// constants when running outside it (unit tests).
  public static func info(bundle: Bundle = .main) -> [String: Any] {
    let rawDict = bundle.infoDictionary ?? [:]
    let sceneManifest = rawDict["UIApplicationSceneManifest"] as? [String: Any]
    let sceneConfigs = sceneManifest?["UISceneConfigurations"] as? [String: Any]
    let appScenes = sceneConfigs?["UIWindowSceneSessionRoleApplication"] as? [[String: Any]] ?? []
    let isApp = appScenes.contains {
      ($0["UISceneDelegateClassName"] as? String) == "KotoriSceneDelegate"
    }
    let dict = isApp ? rawDict : [:]
    func value(_ key: String, _ fallback: String) -> String {
      guard let v = dict[key] as? String, !v.isEmpty, !v.hasPrefix("$(") else { return fallback }
      return v
    }
    return [
      "name": value("CFBundleDisplayName", appName),
      "id": (isApp ? bundle.bundleIdentifier : nil) ?? defaultBundleId,
      "build": value("CFBundleVersion", fallbackBuild),
      "version": value("CFBundleShortVersionString", fallbackVersion),
    ]
  }

  public override func load() {
    let center = NotificationCenter.default
    observers.append(
      center.addObserver(
        forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.notifyListeners("appStateChange", data: ["isActive": true])
        self?.notifyListeners("resume", data: [:])
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.notifyListeners("appStateChange", data: ["isActive": false])
        self?.notifyListeners("pause", data: [:])
      })
  }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "getInfo":
      call.resolve(AppPlugin.info())
    case "getState":
      call.resolve(["isActive": UIApplication.shared.applicationState == .active])
    case "getLaunchUrl":
      call.resolve([:])
    case "minimizeApp", "exitApp", "toggleBackButtonHandler":
      // iOS apps cannot minimise/exit themselves programmatically; resolve as a no-op.
      call.resolve()
    default:
      call.unimplemented()
    }
  }
}

/// `@capacitor/preferences` over `UserDefaults` (`CapacitorStorage.` key prefix like upstream).
@MainActor
public final class PreferencesPlugin: CapacitorPlugin {
  private var group = "CapacitorStorage"
  private let defaults: UserDefaults

  public init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    super.init(pluginId: "Preferences")
  }

  public override var promiseMethods: [String] {
    ["configure", "get", "set", "remove", "keys", "clear", "migrate", "removeOld"]
  }

  private var prefix: String { group == "NativeStorage" ? "" : group + "." }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "configure":
      if let g = call.string("group") { group = g }
      call.resolve()
    case "get":
      guard let key = call.string("key") else { return call.reject("Must provide a key") }
      call.resolve(["value": defaults.string(forKey: prefix + key) ?? NSNull()])
    case "set":
      guard let key = call.string("key") else { return call.reject("Must provide a key") }
      defaults.set(call.string("value") ?? "", forKey: prefix + key)
      call.resolve()
    case "remove":
      guard let key = call.string("key") else { return call.reject("Must provide a key") }
      defaults.removeObject(forKey: prefix + key)
      call.resolve()
    case "keys":
      call.resolve(["keys": ownKeys().map { String($0.dropFirst(prefix.count)) }])
    case "clear":
      ownKeys().forEach { defaults.removeObject(forKey: $0) }
      call.resolve()
    case "migrate":
      call.resolve(["migrated": [String](), "existing": [String]()])
    case "removeOld":
      call.resolve()
    default:
      call.unimplemented()
    }
  }

  private func ownKeys() -> [String] {
    defaults.dictionaryRepresentation().keys.filter { prefix.isEmpty || $0.hasPrefix(prefix) }
      .sorted()
  }
}
