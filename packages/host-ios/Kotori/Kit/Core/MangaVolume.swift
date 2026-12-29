import Foundation

/// A manga volume: page images from a `.cbz`/`.zip` archive or an image folder, plus optional
/// `.mokuro` OCR overlays matched to pages.
public final class MangaVolume: @unchecked Sendable {
  public enum Source: Sendable {
    case archive(ZipArchive)
    case folder(URL)
  }

  public let title: String
  public let source: Source
  /// Page identifiers (archive entry paths or file paths relative to the folder), natural-sorted.
  public let pages: [String]
  private let lock = NSLock()
  private var ocr: [Int: MangaPageOCR] = [:]
  public private(set) var mokuroTitle: String?

  public init(title: String, source: Source, pages: [String]) {
    self.title = title
    self.source = source
    self.pages = pages
  }

  /// Opens a `.cbz`/`.zip` archive, attaching any `.mokuro` inside it or `sidecarMokuro`.
  public static func open(archive url: URL, sidecarMokuro: URL? = nil) throws -> MangaVolume {
    let zip = try ZipArchive(url: url)
    return try open(
      zip: zip, title: url.deletingPathExtension().lastPathComponent, sidecarMokuro: sidecarMokuro)
  }

  public static func open(zip: ZipArchive, title: String, sidecarMokuro: URL? = nil) throws
    -> MangaVolume
  {
    let pages = MangaLayout.naturalSort(
      zip.entries.filter { !$0.isDirectory && MangaLayout.isImage($0.path) }.map(\.path))
    let volume = MangaVolume(title: title, source: .archive(zip), pages: pages)
    if let side = sidecarMokuro, let data = try? Data(contentsOf: side),
      let doc = try? MokuroParser.parse(data)
    {
      volume.attach(doc)
    } else if let inner = zip.entries.first(where: { $0.path.lowercased().hasSuffix(".mokuro") }),
      let data = try? zip.read(inner), let doc = try? MokuroParser.parse(data)
    {
      volume.attach(doc)
    }
    return volume
  }

  /// Opens an image folder, attaching a `.mokuro` found next to or inside it.
  public static func open(folder url: URL) throws -> MangaVolume {
    let fm = FileManager.default
    var pages: [String] = []
    if let e = fm.enumerator(at: url, includingPropertiesForKeys: nil) {
      for case let file as URL in e where MangaLayout.isImage(file.path) {
        pages.append(String(file.path.dropFirst(url.path.count + 1)))
      }
    }
    let volume = MangaVolume(
      title: url.lastPathComponent, source: .folder(url), pages: MangaLayout.naturalSort(pages))
    let candidates =
      [
        url.deletingLastPathComponent().appendingPathComponent(url.lastPathComponent + ".mokuro")
      ]
      + ((try? fm.contentsOfDirectory(at: url, includingPropertiesForKeys: nil)) ?? []).filter {
        $0.pathExtension == "mokuro"
      }
    for c in candidates {
      if let data = try? Data(contentsOf: c), let doc = try? MokuroParser.parse(data) {
        volume.attach(doc)
        break
      }
    }
    return volume
  }

  /// Matches mokuro pages to image pages by path (then file name, then order).
  public func attach(_ doc: MokuroDocument) {
    lock.lock()
    defer { lock.unlock() }
    mokuroTitle = doc.title
    for (i, p) in doc.pages.enumerated() {
      if let hit = MokuroParser.resolve(imagePath: p.imagePath, in: pages),
        let idx = pages.firstIndex(of: hit)
      {
        ocr[idx] = p
      } else if i < pages.count, ocr[i] == nil {
        ocr[i] = p
      }
    }
  }

  public func imageData(page: Int) throws -> Data {
    guard pages.indices.contains(page) else { throw ZipError.entryNotFound("page \(page)") }
    switch source {
    case .archive(let zip): return try zip.read(pages[page])
    case .folder(let url): return try Data(contentsOf: url.appendingPathComponent(pages[page]))
    }
  }

  public func ocrPage(_ page: Int) -> MangaPageOCR? {
    lock.lock()
    defer { lock.unlock() }
    return ocr[page]
  }

  /// Stores live OCR results (e.g. from Apple Vision) for a page.
  public func setOCR(_ page: MangaPageOCR, at index: Int) {
    lock.lock()
    defer { lock.unlock() }
    ocr[index] = page
  }

  public var ocrPageCount: Int {
    lock.lock()
    defer { lock.unlock() }
    return ocr.count
  }

  /// Exports all OCR (mokuro + Vision) as a `.mokuro` document.
  public func exportMokuro() -> MokuroDocument {
    lock.lock()
    defer { lock.unlock() }
    let pagesOut = pages.indices.map { i in
      ocr[i].map {
        MangaPageOCR(imagePath: pages[i], width: $0.width, height: $0.height, blocks: $0.blocks)
      }
        ?? MangaPageOCR(imagePath: pages[i], width: 0, height: 0, blocks: [])
    }
    return MokuroDocument(
      version: "0.2.0", title: mokuroTitle ?? title, volume: title, pages: pagesOut, warnings: [])
  }
}
