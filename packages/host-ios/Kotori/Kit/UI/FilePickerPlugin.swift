import Foundation
import UIKit
import UniformTypeIdentifiers

/// `FilePicker` (the `@capawesome/capacitor-file-picker` surface used by `@kotori/host-android`)
/// over `UIDocumentPickerViewController`. Picked items are copied into
/// `<dataRoot>/imports/<timestamp>-<name>` so `Filesystem.readdir` / `stat` / `readFile` and
/// `convertFileSrc` playback keep working after the security scope ends (and across launches).
@MainActor
public final class FilePickerPlugin: CapacitorPlugin, UIDocumentPickerDelegate {
  public let importsRoot: URL
  private var pending: (call: CapacitorPluginCall, directory: Bool)?

  public init(dataRoot: URL) {
    self.importsRoot = dataRoot.appendingPathComponent("imports", isDirectory: true)
    super.init(pluginId: "FilePicker")
  }

  public override var promiseMethods: [String] {
    [
      "pickDirectory", "pickFiles", "pickImages", "pickMedia", "pickVideos", "copyFile",
      "convertHeicToJpeg",
    ]
  }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "pickDirectory":
      present(call, types: [.folder], multiple: false, directory: true)
    case "pickFiles":
      let mimes = (call.options["types"] as? [String]) ?? []
      let limit = call.int("limit") ?? 0
      present(
        call, types: FilePickerPlugin.contentTypes(forMIMETypes: mimes), multiple: limit != 1,
        directory: false)
    case "pickImages":
      present(call, types: [.image], multiple: (call.int("limit") ?? 0) != 1, directory: false)
    case "pickVideos":
      present(
        call, types: [.movie, .video], multiple: (call.int("limit") ?? 0) != 1, directory: false)
    case "pickMedia":
      present(
        call, types: [.image, .movie, .video], multiple: (call.int("limit") ?? 0) != 1,
        directory: false)
    default:
      call.unimplemented()
    }
  }

  /// Picker content types for MIME filters; any unknown MIME widens the filter to `.item` so
  /// e.g. `.srt` / `.ass` (no registered UTType on iOS) stay selectable.
  nonisolated public static func contentTypes(forMIMETypes mimes: [String]) -> [UTType] {
    guard !mimes.isEmpty else { return [.item] }
    var types: [UTType] = []
    for mime in mimes {
      if mime.hasSuffix("/*"), let base = mime.split(separator: "/").first {
        switch base {
        case "image": types.append(.image)
        case "video": types.append(.movie)
        case "audio": types.append(.audio)
        case "text": types.append(.text)
        default: return [.item]
        }
        continue
      }
      guard let type = UTType(mimeType: mime), !type.isDynamic else { return [.item] }
      types.append(type)
    }
    return types.isEmpty ? [.item] : types
  }

  private func present(
    _ call: CapacitorPluginCall, types: [UTType], multiple: Bool, directory: Bool
  ) {
    guard pending == nil else {
      call.reject("A picker is already open")
      return
    }
    guard let presenter = bridge?.presentingViewController() else {
      call.reject("No view controller to present the picker", code: "UNAVAILABLE")
      return
    }
    // Directories are opened in place (security-scoped) and copied; files are opened as copies.
    let picker = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: !directory)
    picker.allowsMultipleSelection = multiple && !directory
    picker.delegate = self
    picker.modalPresentationStyle = .formSheet
    pending = (call, directory)
    presenter.present(picker, animated: true)
  }

  public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    guard let pending else { return }
    self.pending = nil
    pending.call.reject("\(pending.call.methodName) canceled.")
  }

  public func documentPicker(
    _ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]
  ) {
    guard let pending else { return }
    self.pending = nil
    let importsRoot = self.importsRoot
    let call = pending.call
    let urlsBox = UncheckedBox(urls)
    if pending.directory {
      call.runAsync {
        guard let folder = urlsBox.value.first else {
          throw CapacitorPluginError("pickDirectory canceled.")
        }
        let copy = try FilePickerPlugin.importItem(folder, into: importsRoot)
        return ["path": CapacitorPath.fileURI(copy)]
      }
    } else {
      call.runAsync {
        let files = try urlsBox.value.map { url -> [String: Any] in
          let copy = try FilePickerPlugin.importItem(url, into: importsRoot)
          let size =
            ((try? FileManager.default.attributesOfItem(atPath: copy.path))?[.size] as? NSNumber)?
            .int64Value ?? 0
          let mime =
            UTType(filenameExtension: copy.pathExtension)?.preferredMIMEType
            ?? CapacitorMIME.type(forPath: copy.path)
          return [
            "name": url.lastPathComponent,
            "path": CapacitorPath.fileURI(copy),
            "mimeType": mime,
            "size": size,
          ]
        }
        return ["files": files]
      }
    }
  }

  /// Copies (APFS-clones when possible) a picked file/folder to `<importsRoot>/<ts>-<safeName>`.
  nonisolated public static func importItem(
    _ source: URL, into importsRoot: URL, now: Date = Date()
  ) throws -> URL {
    let fm = FileManager.default
    try fm.createDirectory(at: importsRoot, withIntermediateDirectories: true)
    let scoped = source.startAccessingSecurityScopedResource()
    defer { if scoped { source.stopAccessingSecurityScopedResource() } }
    let stamp = String(Int64(now.timeIntervalSince1970 * 1000), radix: 36)
    var destination = importsRoot.appendingPathComponent(
      "\(stamp)-\(safeName(source.lastPathComponent))")
    var suffix = 1
    while fm.fileExists(atPath: destination.path) {
      destination = importsRoot.appendingPathComponent(
        "\(stamp)-\(suffix)-\(safeName(source.lastPathComponent))")
      suffix += 1
    }
    // `asCopy: true` pickers hand us a private copy in tmp/…-Inbox: move it instead of copying
    // a multi-GB video twice.
    if isAppTemporaryCopy(source) {
      do {
        try fm.moveItem(at: source, to: destination)
        return destination
      } catch {
        // Fall through to a coordinated copy.
      }
    }
    var coordinationError: NSError?
    var copyError: Error?
    NSFileCoordinator().coordinate(
      readingItemAt: source, options: [.withoutChanges], error: &coordinationError
    ) { readURL in
      do {
        try fm.copyItem(at: readURL, to: destination)
      } catch {
        copyError = error
      }
    }
    if let error = copyError ?? coordinationError {
      throw CapacitorPluginError("Import failed: \(error.localizedDescription)")
    }
    return destination
  }

  /// Whether `url` lives in this app's temporary directory (document-picker Inbox copies).
  nonisolated static func isAppTemporaryCopy(_ url: URL) -> Bool {
    let tmp = FileManager.default.temporaryDirectory.resolvingSymlinksInPath().standardizedFileURL
      .path
    let path = url.resolvingSymlinksInPath().standardizedFileURL.path
    return path.hasPrefix(tmp.hasSuffix("/") ? tmp : tmp + "/")
  }

  /// File-system-safe name (mirrors `safeFileName` in `@kotori/host-android`'s `paths.ts`).
  nonisolated public static func safeName(_ name: String) -> String {
    let forbidden = CharacterSet(charactersIn: "/\\:*?\"<>|\u{0}").union(.controlCharacters)
    let cleaned = String(
      String.UnicodeScalarView(name.unicodeScalars.map { forbidden.contains($0) ? "_" : $0 })
    )
    .trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmed = cleaned.trimmingCharacters(in: CharacterSet(charactersIn: "."))
    return trimmed.isEmpty ? "import" : String(trimmed.prefix(180))
  }
}
