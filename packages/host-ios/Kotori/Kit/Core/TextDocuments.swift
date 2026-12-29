import Foundation

/// A chapter of an immersion text document.
public struct TextChapter: Hashable, Codable, Identifiable, Sendable {
  public var id: Int { index }
  public let index: Int
  public let title: String
  public let paragraphs: [String]
}

/// A readable Japanese text document (pasted text, `.txt`, `.html`, or `.epub`).
public struct TextDocument: Hashable, Codable, Sendable {
  public let title: String
  public let chapters: [TextChapter]

  public var paragraphCount: Int { chapters.reduce(0) { $0 + $1.paragraphs.count } }
}

/// Extracts plain-text paragraphs from text / HTML / EPUB sources.
public enum TextExtractor {
  /// Splits plain text into non-empty paragraphs (keeps Japanese sentence punctuation intact).
  public static func paragraphs(fromPlainText text: String) -> [String] {
    return text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
      .map { $0.trimmingCharacters(in: .whitespaces.union(CharacterSet(charactersIn: "\u{3000}"))) }
      .filter { !$0.isEmpty }
  }

  private static func regexReplace(_ s: String, _ pattern: String, _ template: String) -> String {
    guard
      let re = try? NSRegularExpression(
        pattern: pattern, options: [.caseInsensitive, .dotMatchesLineSeparators])
    else {
      return s
    }
    return re.stringByReplacingMatches(
      in: s, range: NSRange(location: 0, length: (s as NSString).length), withTemplate: template)
  }

  /// Converts (X)HTML to paragraphs: `<rt>`/`<rp>` furigana readings and scripts/styles dropped,
  /// block elements become paragraph breaks, entities decoded.
  public static func paragraphs(fromHTML html: String) -> [String] {
    var s = html
    s = regexReplace(s, "<(script|style|head)\\b.*?</\\1\\s*>", "")
    s = regexReplace(s, "<rt\\b[^>]*>.*?</rt\\s*>", "")
    s = regexReplace(s, "<rp\\b[^>]*>.*?</rp\\s*>", "")
    s = regexReplace(s, "<br\\s*/?>", "\n")
    s = regexReplace(s, "</?(p|div|h[1-6]|li|tr|section|article|blockquote)\\b[^>]*>", "\n")
    s = regexReplace(s, "<[^>]+>", "")
    s = SubtitleParser.decodeEntities(s)
    return paragraphs(fromPlainText: s)
  }

  /// HTML `<title>` (or first heading).
  public static func htmlTitle(_ html: String) -> String? {
    for pattern in ["<title[^>]*>(.*?)</title>", "<h[1-3][^>]*>(.*?)</h[1-3]>"] {
      guard
        let re = try? NSRegularExpression(
          pattern: pattern, options: [.caseInsensitive, .dotMatchesLineSeparators]),
        let m = re.firstMatch(
          in: html, range: NSRange(location: 0, length: (html as NSString).length))
      else { continue }
      let raw = (html as NSString).substring(with: m.range(at: 1))
      let t = paragraphs(fromHTML: raw).joined(separator: " ")
      if !t.isEmpty { return t }
    }
    return nil
  }

  /// Reads an EPUB (OCF zip): `META-INF/container.xml` → OPF manifest + spine → XHTML chapters.
  public static func epub(_ zip: ZipArchive) throws -> TextDocument {
    let container = String(decoding: try zip.read("META-INF/container.xml"), as: UTF8.self)
    guard let opfPath = firstAttribute(container, tag: "rootfile", attribute: "full-path") else {
      throw ZipError.corrupt("EPUB container has no rootfile")
    }
    let opf = String(decoding: try zip.read(opfPath), as: UTF8.self)
    let baseDir = (opfPath as NSString).deletingLastPathComponent
    let title = firstElementText(opf, tag: "dc:title") ?? "EPUB"
    var manifest: [String: String] = [:]
    for item in elements(opf, tag: "item") {
      if let id = attribute(item, "id"), let href = attribute(item, "href") {
        manifest[id] = href.removingPercentEncoding ?? href
      }
    }
    var chapters: [TextChapter] = []
    for itemref in elements(opf, tag: "itemref") {
      guard let idref = attribute(itemref, "idref"), let href = manifest[idref] else { continue }
      let path = baseDir.isEmpty ? href : baseDir + "/" + href
      guard let data = try? zip.read(normalizePath(path)) else { continue }
      let html = String(decoding: data, as: UTF8.self)
      let paras = paragraphs(fromHTML: html)
      guard !paras.isEmpty else { continue }
      chapters.append(
        TextChapter(
          index: chapters.count, title: htmlTitle(html) ?? "Chapter \(chapters.count + 1)",
          paragraphs: paras))
    }
    return TextDocument(title: title, chapters: chapters)
  }

  /// Opens any supported text document from a file.
  public static func document(at url: URL) throws -> TextDocument {
    let title = url.deletingPathExtension().lastPathComponent
    switch url.pathExtension.lowercased() {
    case "epub":
      return try epub(ZipArchive(url: url))
    case "html", "htm", "xhtml":
      let html = SubtitleParser.decode(try Data(contentsOf: url))
      return TextDocument(
        title: htmlTitle(html) ?? title,
        chapters: [TextChapter(index: 0, title: title, paragraphs: paragraphs(fromHTML: html))])
    default:
      let text = SubtitleParser.decode(try Data(contentsOf: url))
      return document(fromText: text, title: title)
    }
  }

  /// Wraps pasted text as a single-chapter document.
  public static func document(fromText text: String, title: String = "Clipboard") -> TextDocument {
    return TextDocument(
      title: title,
      chapters: [TextChapter(index: 0, title: title, paragraphs: paragraphs(fromPlainText: text))])
  }

  /// Splits a paragraph into sentences on 。！？!? and closing brackets.
  public static func sentences(_ paragraph: String) -> [String] {
    var out: [String] = []
    var current = ""
    let enders: Set<Character> = ["。", "！", "？", "!", "?", "…"]
    let closers: Set<Character> = ["」", "』", "）", ")", "】"]
    var chars = Array(paragraph)
    var i = 0
    while i < chars.count {
      current.append(chars[i])
      if enders.contains(chars[i]) {
        while i + 1 < chars.count
          && (closers.contains(chars[i + 1]) || enders.contains(chars[i + 1]))
        {
          i += 1
          current.append(chars[i])
        }
        out.append(current)
        current = ""
      }
      i += 1
    }
    chars.removeAll()
    if !current.trimmingCharacters(in: .whitespaces).isEmpty { out.append(current) }
    return out
  }

  // MARK: - Tiny XML helpers (sufficient for OPF / container.xml)

  static func normalizePath(_ p: String) -> String {
    var parts: [String] = []
    for comp in p.split(separator: "/") {
      if comp == ".." {
        _ = parts.popLast()
      } else if comp != "." {
        parts.append(String(comp))
      }
    }
    return parts.joined(separator: "/")
  }

  static func elements(_ xml: String, tag: String) -> [String] {
    guard
      let re = try? NSRegularExpression(
        pattern: "<\(NSRegularExpression.escapedPattern(for: tag))\\b[^>]*>",
        options: [.caseInsensitive])
    else { return [] }
    let ns = xml as NSString
    return re.matches(in: xml, range: NSRange(location: 0, length: ns.length)).map {
      ns.substring(with: $0.range)
    }
  }

  static func attribute(_ element: String, _ name: String) -> String? {
    guard
      let re = try? NSRegularExpression(
        pattern:
          "\\b\(NSRegularExpression.escapedPattern(for: name))\\s*=\\s*(\"([^\"]*)\"|'([^']*)')"),
      let m = re.firstMatch(
        in: element, range: NSRange(location: 0, length: (element as NSString).length))
    else { return nil }
    let ns = element as NSString
    if m.range(at: 2).location != NSNotFound { return ns.substring(with: m.range(at: 2)) }
    if m.range(at: 3).location != NSNotFound { return ns.substring(with: m.range(at: 3)) }
    return nil
  }

  static func firstAttribute(_ xml: String, tag: String, attribute name: String) -> String? {
    return elements(xml, tag: tag).lazy.compactMap { attribute($0, name) }.first
  }

  static func firstElementText(_ xml: String, tag: String) -> String? {
    let t = NSRegularExpression.escapedPattern(for: tag)
    guard
      let re = try? NSRegularExpression(
        pattern: "<\(t)\\b[^>]*>(.*?)</\(t)>",
        options: [.caseInsensitive, .dotMatchesLineSeparators]),
      let m = re.firstMatch(in: xml, range: NSRange(location: 0, length: (xml as NSString).length))
    else { return nil }
    return SubtitleParser.decodeEntities((xml as NSString).substring(with: m.range(at: 1)))
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }
}
