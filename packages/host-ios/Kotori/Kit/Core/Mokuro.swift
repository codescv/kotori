import CoreGraphics
import Foundation

/// An OCR text block on a manga page (speech bubble), in image pixel coordinates.
public struct MangaTextBlock: Equatable, Codable, Identifiable, Sendable {
  public var id: Int { index }
  public let index: Int
  public let box: CGRect
  public let vertical: Bool
  public let fontSize: Double
  public let lines: [String]
  /// Per-line polygons (`lines_coords`), each a list of points.
  public let lineCoords: [[CGPoint]]
  public let source: Source

  public enum Source: String, Codable, Sendable { case mokuro, vision, manual }

  public var text: String { lines.joined() }

  public init(
    index: Int, box: CGRect, vertical: Bool, fontSize: Double, lines: [String],
    lineCoords: [[CGPoint]] = [], source: Source = .mokuro
  ) {
    self.index = index
    self.box = box
    self.vertical = vertical
    self.fontSize = fontSize
    self.lines = lines
    self.lineCoords = lineCoords
    self.source = source
  }

  /// Bounding rect of each line (from `lines_coords`, falling back to slicing the block box).
  public var lineRects: [CGRect] {
    if lineCoords.count == lines.count, !lineCoords.isEmpty, lineCoords.allSatisfy({ !$0.isEmpty })
    {
      return lineCoords.map { pts in
        let xs = pts.map(\.x)
        let ys = pts.map(\.y)
        return CGRect(
          x: xs.min()!, y: ys.min()!, width: xs.max()! - xs.min()!, height: ys.max()! - ys.min()!)
      }
    }
    guard !lines.isEmpty else { return [] }
    let n = CGFloat(lines.count)
    return (0..<lines.count).map { i in
      if vertical {
        // Vertical Japanese lines run right-to-left.
        let w = box.width / n
        return CGRect(x: box.maxX - w * CGFloat(i + 1), y: box.minY, width: w, height: box.height)
      }
      let h = box.height / n
      return CGRect(x: box.minX, y: box.minY + h * CGFloat(i), width: box.width, height: h)
    }
  }

  /// Character offset within `text` of the point `p` (image coordinates), for tap-to-lookup.
  public func characterOffset(at p: CGPoint) -> Int? {
    let rects = lineRects
    var offset = 0
    for (i, r) in rects.enumerated() {
      let line = Array(lines[i])
      let expanded = r.insetBy(dx: -2, dy: -2)
      if expanded.contains(p), !line.isEmpty {
        let frac: CGFloat
        if vertical {
          frac = r.height > 0 ? (p.y - r.minY) / r.height : 0
        } else {
          frac = r.width > 0 ? (p.x - r.minX) / r.width : 0
        }
        let idx = min(line.count - 1, max(0, Int(frac * CGFloat(line.count))))
        return offset + idx
      }
      offset += line.count
    }
    return box.contains(p) ? 0 : nil
  }
}

/// A manga page with optional OCR blocks.
public struct MangaPageOCR: Equatable, Codable, Sendable {
  public let imagePath: String
  public let width: Double
  public let height: Double
  public var blocks: [MangaTextBlock]

  public init(imagePath: String, width: Double, height: Double, blocks: [MangaTextBlock]) {
    self.imagePath = imagePath
    self.width = width
    self.height = height
    self.blocks = blocks
  }

  /// Topmost block containing `p` (later blocks are drawn on top).
  public func block(at p: CGPoint) -> MangaTextBlock? {
    return blocks.last(where: { $0.box.insetBy(dx: -4, dy: -4).contains(p) })
  }
}

/// A parsed `.mokuro` document.
public struct MokuroDocument: Equatable, Codable, Sendable {
  public let version: String
  public let title: String?
  public let volume: String?
  public let pages: [MangaPageOCR]
  public let warnings: [String]
}

public enum MokuroError: Error, Equatable {
  case invalidJSON
  case noPages
}

/// `.mokuro` (v0.2) and legacy per-page mokuro OCR JSON parsing (port of Kotori `manga/mokuro.ts`).
public enum MokuroParser {
  private static func num(_ v: Any?, _ fallback: Double = 0) -> Double {
    if let n = v as? NSNumber { return n.doubleValue }
    if let s = v as? String, let d = Double(s) { return d }
    return fallback
  }

  private static func box(_ v: Any?) -> CGRect? {
    guard let a = v as? [Any], a.count >= 4 else { return nil }
    let x1 = num(a[0])
    let y1 = num(a[1])
    let x2 = num(a[2])
    let y2 = num(a[3])
    return CGRect(x: min(x1, x2), y: min(y1, y2), width: abs(x2 - x1), height: abs(y2 - y1))
  }

  static func parseBlock(_ raw: [String: Any], index: Int, warnings: inout [String])
    -> MangaTextBlock
  {
    let rect =
      box(raw["box"])
      ?? {
        warnings.append("block \(index): missing box")
        return .zero
      }()
    let lines = ((raw["lines"] as? [Any]) ?? []).map { ($0 as? String) ?? "\($0)" }
    var coords: [[CGPoint]] = []
    for line in (raw["lines_coords"] as? [Any]) ?? [] {
      let pts = ((line as? [Any]) ?? []).compactMap { p -> CGPoint? in
        guard let a = p as? [Any], a.count >= 2 else { return nil }
        return CGPoint(x: num(a[0]), y: num(a[1]))
      }
      coords.append(pts)
    }
    let src = MangaTextBlock.Source(rawValue: (raw["source"] as? String) ?? "") ?? .mokuro
    return MangaTextBlock(
      index: index, box: rect, vertical: (raw["vertical"] as? Bool) ?? false,
      fontSize: num(raw["font_size"]), lines: lines, lineCoords: coords, source: src)
  }

  static func parsePage(_ raw: [String: Any], index: Int, warnings: inout [String]) -> MangaPageOCR
  {
    let blocks = ((raw["blocks"] as? [Any]) ?? []).enumerated().compactMap {
      i, b -> MangaTextBlock? in
      guard let o = b as? [String: Any] else {
        warnings.append("page \(index) block \(i): not an object")
        return nil
      }
      return parseBlock(o, index: i, warnings: &warnings)
    }
    let path = (raw["img_path"] as? String) ?? (raw["url"] as? String) ?? ""
    return MangaPageOCR(
      imagePath: path.replacingOccurrences(of: "\\", with: "/"),
      width: num(raw["img_width"] ?? raw["width"]), height: num(raw["img_height"] ?? raw["height"]),
      blocks: blocks)
  }

  /// Parses `.mokuro` JSON (or a single legacy page JSON object).
  public static func parse(_ data: Data) throws -> MokuroDocument {
    guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw MokuroError.invalidJSON
    }
    var warnings: [String] = []
    if let pages = root["pages"] as? [Any] {
      let parsed = pages.enumerated().compactMap { i, p -> MangaPageOCR? in
        guard let o = p as? [String: Any] else {
          warnings.append("page \(i): not an object")
          return nil
        }
        return parsePage(o, index: i, warnings: &warnings)
      }
      return MokuroDocument(
        version: (root["version"] as? String) ?? "", title: root["title"] as? String,
        volume: root["volume"] as? String, pages: parsed, warnings: warnings)
    }
    if root["blocks"] != nil {
      return MokuroDocument(
        version: (root["version"] as? String) ?? "0.1", title: nil, volume: nil,
        pages: [parsePage(root, index: 0, warnings: &warnings)], warnings: warnings)
    }
    throw MokuroError.noPages
  }

  /// Serialises OCR pages back to `.mokuro` v0.2 JSON (e.g. after Vision OCR of raw pages).
  public static func serialize(_ doc: MokuroDocument) throws -> Data {
    let pages: [[String: Any]] = doc.pages.map { p in
      [
        "img_path": p.imagePath, "img_width": p.width, "img_height": p.height,
        "blocks": p.blocks.map { b -> [String: Any] in
          [
            "box": [b.box.minX, b.box.minY, b.box.maxX, b.box.maxY], "vertical": b.vertical,
            "font_size": b.fontSize, "lines": b.lines, "source": b.source.rawValue,
            "lines_coords": b.lineCoords.map { $0.map { [$0.x, $0.y] } },
          ]
        },
      ]
    }
    var root: [String: Any] = [
      "version": doc.version.isEmpty ? "0.2.0" : doc.version, "pages": pages,
    ]
    if let t = doc.title { root["title"] = t }
    if let v = doc.volume { root["volume"] = v }
    return try JSONSerialization.data(withJSONObject: root, options: [.sortedKeys])
  }

  /// Matches a mokuro page `img_path` to an archive entry (by full path, then by file name).
  public static func resolve(imagePath: String, in paths: [String]) -> String? {
    if paths.contains(imagePath) { return imagePath }
    let name = (imagePath as NSString).lastPathComponent
    if let hit = paths.first(where: { $0.hasSuffix("/" + imagePath) }) { return hit }
    return paths.first(where: { ($0 as NSString).lastPathComponent == name })
  }
}

/// Reading direction / spread layout for manga pages.
public enum MangaLayout {
  /// Natural ("human") sort of file names: `p2.jpg` < `p10.jpg`.
  public static func naturalSort(_ paths: [String]) -> [String] {
    return paths.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
  }

  public static let imageExtensions: Set<String> = [
    "jpg", "jpeg", "png", "webp", "gif", "avif", "bmp", "heic",
  ]

  public static func isImage(_ path: String) -> Bool {
    let name = (path as NSString).lastPathComponent
    if name.hasPrefix(".") || path.contains("__MACOSX/") { return false }
    return imageExtensions.contains((path as NSString).pathExtension.lowercased())
  }

  /// Groups page indices into two-page spreads for iPad landscape. The cover (page 0) is shown
  /// alone when `coverAlone`; each pair is ordered right-to-left when `rightToLeft`
  /// (i.e. `[left, right]` screen order, so RTL yields `[i+1, i]`).
  public static func spreads(pageCount: Int, coverAlone: Bool = true, rightToLeft: Bool = true)
    -> [[Int]]
  {
    guard pageCount > 0 else { return [] }
    var out: [[Int]] = []
    var i = 0
    if coverAlone {
      out.append([0])
      i = 1
    }
    while i < pageCount {
      if i + 1 < pageCount {
        out.append(rightToLeft ? [i + 1, i] : [i, i + 1])
        i += 2
      } else {
        out.append([i])
        i += 1
      }
    }
    return out
  }

  /// Index of the spread containing `page`.
  public static func spreadIndex(containing page: Int, in spreads: [[Int]]) -> Int {
    return spreads.firstIndex(where: { $0.contains(page) }) ?? 0
  }

  /// Aspect-fit rect of an image of `imageSize` inside `container`.
  public static func aspectFit(imageSize: CGSize, in container: CGRect) -> CGRect {
    guard imageSize.width > 0, imageSize.height > 0 else { return container }
    let scale = min(container.width / imageSize.width, container.height / imageSize.height)
    let w = imageSize.width * scale
    let h = imageSize.height * scale
    return CGRect(x: container.midX - w / 2, y: container.midY - h / 2, width: w, height: h)
  }

  /// Maps an image-space rect to view space given the displayed image frame.
  public static func viewRect(_ imageRect: CGRect, imageSize: CGSize, displayed: CGRect) -> CGRect {
    guard imageSize.width > 0, imageSize.height > 0 else { return .zero }
    let sx = displayed.width / imageSize.width
    let sy = displayed.height / imageSize.height
    return CGRect(
      x: displayed.minX + imageRect.minX * sx, y: displayed.minY + imageRect.minY * sy,
      width: imageRect.width * sx, height: imageRect.height * sy)
  }

  /// Maps a view-space point back to image space.
  public static func imagePoint(_ p: CGPoint, imageSize: CGSize, displayed: CGRect) -> CGPoint {
    guard displayed.width > 0, displayed.height > 0 else { return .zero }
    return CGPoint(
      x: (p.x - displayed.minX) * imageSize.width / displayed.width,
      y: (p.y - displayed.minY) * imageSize.height / displayed.height)
  }
}

/// Geometry helpers for Apple Vision OCR results (normalized, bottom-left origin).
public enum VisionGeometry {
  /// Converts a Vision normalized bounding box to top-left-origin image pixels.
  public static func imageRect(fromNormalized r: CGRect, imageSize: CGSize) -> CGRect {
    return CGRect(
      x: r.minX * imageSize.width, y: (1 - r.maxY) * imageSize.height,
      width: r.width * imageSize.width,
      height: r.height * imageSize.height)
  }

  /// Builds manga text blocks from recognized observations (`text`, normalized box), merging
  /// adjacent vertical columns that belong to the same speech bubble.
  public static func blocks(
    from observations: [(text: String, box: CGRect)], imageSize: CGSize, mergeGap: CGFloat = 0.6
  ) -> [MangaTextBlock] {
    struct Line {
      var text: String
      var rect: CGRect
      var vertical: Bool
    }
    var lines: [Line] = observations.compactMap { o in
      let t = o.text.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !t.isEmpty else { return nil }
      let rect = imageRect(fromNormalized: o.box, imageSize: imageSize)
      let vertical = rect.height > rect.width * 1.5 && t.count > 1
      return Line(text: t, rect: rect, vertical: vertical)
    }
    // Vertical text reads right-to-left, horizontal top-to-bottom.
    lines.sort { a, b in
      if a.vertical != b.vertical { return a.vertical }
      if a.vertical { return a.rect.maxX > b.rect.maxX }
      return a.rect.minY < b.rect.minY
    }
    var groups: [[Line]] = []
    for line in lines {
      if let gi = groups.lastIndex(where: { g in
        guard let last = g.last, last.vertical == line.vertical else { return false }
        let size =
          line.vertical
          ? max(last.rect.width, line.rect.width) : max(last.rect.height, line.rect.height)
        let grown = last.rect.insetBy(dx: -size * mergeGap, dy: -size * mergeGap)
        return grown.intersects(line.rect)
      }) {
        groups[gi].append(line)
      } else {
        groups.append([line])
      }
    }
    return groups.enumerated().map { i, g in
      let box = g.dropFirst().reduce(g[0].rect) { $0.union($1.rect) }
      let vertical = g[0].vertical
      let fontSize = vertical ? g.map(\.rect.width).max() ?? 0 : g.map(\.rect.height).max() ?? 0
      return MangaTextBlock(
        index: i, box: box, vertical: vertical, fontSize: Double(fontSize), lines: g.map(\.text),
        lineCoords: g.map { l in
          [
            CGPoint(x: l.rect.minX, y: l.rect.minY), CGPoint(x: l.rect.maxX, y: l.rect.minY),
            CGPoint(x: l.rect.maxX, y: l.rect.maxY), CGPoint(x: l.rect.minX, y: l.rect.maxY),
          ]
        }, source: .vision)
    }
  }
}
