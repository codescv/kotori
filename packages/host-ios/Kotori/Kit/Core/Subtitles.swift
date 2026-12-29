import Foundation

/// Subtitle file formats supported by the anime player.
public enum SubtitleFormat: String, Codable, Sendable, CaseIterable {
  case srt, vtt, ass

  /// Format guessed from a file name extension (`.ssa` is parsed as ASS).
  public init?(fileName: String) {
    switch (fileName as NSString).pathExtension.lowercased() {
    case "srt": self = .srt
    case "vtt", "webvtt": self = .vtt
    case "ass", "ssa": self = .ass
    default: return nil
    }
  }
}

/// One timed subtitle line.
public struct SubtitleCue: Hashable, Identifiable, Codable, Sendable {
  public var id: Int { index }
  public var index: Int
  public var startMs: Int
  public var endMs: Int
  /// Clean display text (tags removed, `\N` → newline).
  public var text: String
  public var style: String?
  public var actor: String?
  /// ASS `\pos` x/y as fractions of PlayRes (for karaoke per-character merging).
  public var posX: Double?
  public var posY: Double?
  public var layer: Int

  public init(
    index: Int, startMs: Int, endMs: Int, text: String, style: String? = nil, actor: String? = nil,
    posX: Double? = nil, posY: Double? = nil, layer: Int = 0
  ) {
    self.index = index
    self.startMs = startMs
    self.endMs = endMs
    self.text = text
    self.style = style
    self.actor = actor
    self.posX = posX
    self.posY = posY
    self.layer = layer
  }

  public var durationMs: Int { endMs - startMs }
}

/// A parsed subtitle track.
public struct SubtitleTrack: Hashable, Codable, Sendable {
  public var format: SubtitleFormat
  public var cues: [SubtitleCue]
  public var title: String?
  public var warnings: [String]

  public init(
    format: SubtitleFormat, cues: [SubtitleCue], title: String? = nil, warnings: [String] = []
  ) {
    self.format = format
    self.cues = cues
    self.title = title
    self.warnings = warnings
  }

  /// Heuristic: whether most cues contain Japanese script.
  public var looksJapanese: Bool {
    let sample = cues.prefix(200)
    guard !sample.isEmpty else { return false }
    let jp = sample.filter { $0.text.unicodeScalars.contains(where: { Kana.isKana($0) }) }.count
    return jp * 3 >= sample.count
  }
}

/// SRT / WebVTT / ASS-SSA subtitle parsing (ported from Kotori `packages/core/src/subtitle`).
public enum SubtitleParser {
  /// Decodes subtitle bytes: UTF-8 (BOM optional), UTF-16 LE/BE BOM, then Shift-JIS / GB18030.
  public static func decode(_ data: Data) -> String {
    if data.starts(with: [0xFF, 0xFE]) {
      return String(data: data, encoding: .utf16LittleEndian).map {
        String($0.drop(while: { $0 == "\u{FEFF}" }))
      } ?? ""
    }
    if data.starts(with: [0xFE, 0xFF]) {
      return String(data: data, encoding: .utf16BigEndian).map {
        String($0.drop(while: { $0 == "\u{FEFF}" }))
      } ?? ""
    }
    if let s = String(data: data, encoding: .utf8) { return s }
    if let s = String(data: data, encoding: .shiftJIS) { return s }
    let gb = CFStringConvertEncodingToNSStringEncoding(
      CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue))
    if let s = String(data: data, encoding: String.Encoding(rawValue: gb)) { return s }
    return String(decoding: data, as: UTF8.self)
  }

  /// Sniffs the format from content.
  public static func detectFormat(_ text: String) -> SubtitleFormat {
    let head = text.prefix(4096)
    if head.contains("[Script Info]") || head.contains("[Events]") || head.contains("Dialogue:") {
      return .ass
    }
    if head.trimmingCharacters(
      in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{FEFF}"))
    ).hasPrefix("WEBVTT") {
      return .vtt
    }
    return .srt
  }

  /// Parses `text` using `format` (or content sniffing when nil).
  public static func parse(_ text: String, format: SubtitleFormat? = nil) -> SubtitleTrack {
    switch format ?? detectFormat(text) {
    case .srt: return parseSRT(text)
    case .vtt: return parseVTT(text)
    case .ass: return parseASS(text)
    }
  }

  /// Parses `data` named `fileName`.
  public static func parse(data: Data, fileName: String) -> SubtitleTrack {
    let text = decode(data)
    return parse(text, format: SubtitleFormat(fileName: fileName) ?? detectFormat(text))
  }

  // MARK: - Shared helpers

  static func lines(_ text: String) -> [String] {
    var t = text
    if t.hasPrefix("\u{FEFF}") { t.removeFirst() }
    return t.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
      .components(separatedBy: "\n")
  }

  /// Parses `[[hh:]mm:]ss[.,fff]` to milliseconds.
  public static func parseClock(_ s: String) -> Int? {
    let trimmed = s.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty else { return nil }
    var main = trimmed
    var frac = 0
    if let sep = trimmed.lastIndex(where: { $0 == "." || $0 == "," }) {
      main = String(trimmed[..<sep])
      var f = String(trimmed[trimmed.index(after: sep)...])
      guard !f.isEmpty, f.count <= 3, f.allSatisfy(\.isASCII), f.allSatisfy(\.isNumber) else {
        if f.count > 3, f.allSatisfy(\.isNumber) {
          f = String(f.prefix(3))
          frac = Int(f) ?? 0
          return clockMain(main).map { $0 + frac }
        }
        return nil
      }
      while f.count < 3 { f += "0" }
      frac = Int(f) ?? 0
    }
    return clockMain(main).map { $0 + frac }
  }

  private static func clockMain(_ main: String) -> Int? {
    let parts = main.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
    guard (1...3).contains(parts.count),
      parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isNumber) })
    else {
      return nil
    }
    let nums = parts.compactMap { Int($0) }
    guard nums.count == parts.count else { return nil }
    var h = 0
    var m = 0
    var sec = 0
    switch nums.count {
    case 3: (h, m, sec) = (nums[0], nums[1], nums[2])
    case 2: (m, sec) = (nums[0], nums[1])
    default: sec = nums[0]
    }
    return ((h * 60 + m) * 60 + sec) * 1000
  }

  /// Parses an `start --> end [settings]` timing line.
  static func parseTiming(_ line: String) -> (Int, Int)? {
    guard let arrow = line.range(of: "-->") else { return nil }
    let left = line[..<arrow.lowerBound].trimmingCharacters(in: .whitespaces)
    let rightFull = line[arrow.upperBound...].trimmingCharacters(in: .whitespaces)
    let right =
      rightFull.split(whereSeparator: { $0 == " " || $0 == "\t" }).first.map(String.init) ?? ""
    guard let s = parseClock(left), let e = parseClock(right) else { return nil }
    return (s, e)
  }

  private static let namedEntities: [String: String] = [
    "amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'", "nbsp": " ", "lrm": "", "rlm": "",
  ]

  static func decodeEntities(_ text: String) -> String {
    guard text.contains("&") else { return text }
    let regex = try! NSRegularExpression(pattern: "&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);")
    let ns = text as NSString
    var out = ""
    var last = 0
    for m in regex.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
      out += ns.substring(with: NSRange(location: last, length: m.range.location - last))
      let body = ns.substring(with: m.range(at: 1))
      var replacement = ns.substring(with: m.range)
      if body.hasPrefix("#x") || body.hasPrefix("#X") {
        if let cp = UInt32(body.dropFirst(2), radix: 16), let u = Unicode.Scalar(cp) {
          replacement = String(Character(u))
        }
      } else if body.hasPrefix("#") {
        if let cp = UInt32(body.dropFirst()), let u = Unicode.Scalar(cp) {
          replacement = String(Character(u))
        }
      } else if let named = namedEntities[body.lowercased()] {
        replacement = named
      }
      out += replacement
      last = m.range.location + m.range.length
    }
    out += ns.substring(from: last)
    return out
  }

  private static func replace(_ text: String, _ pattern: String, _ with: String) -> String {
    guard
      let re = try? NSRegularExpression(
        pattern: pattern, options: [.caseInsensitive, .dotMatchesLineSeparators])
    else {
      return text
    }
    return re.stringByReplacingMatches(
      in: text, range: NSRange(location: 0, length: (text as NSString).length), withTemplate: with)
  }

  /// Cleans an SRT / VTT payload: ruby readings dropped, HTML/VTT tags and `{\…}` overrides
  /// removed, `\N` → newline, entities decoded, half-width kana normalised, lines trimmed.
  public static func stripHTML(_ raw: String) -> String {
    var t = raw.replacingOccurrences(of: "\r\n", with: "\n")
    t = replace(t, "<rt\\b[^>]*>.*?(</rt\\s*>|(?=</ruby\\s*>)|$)", "")
    t = replace(t, "<rp\\b[^>]*>.*?(</rp\\s*>|$)", "")
    t = replace(t, "\\{\\\\[^}]*\\}", "")
    t = replace(t, "</?[A-Za-z][^<>]*>", "")
    t = replace(t, "<\\d{1,3}(:\\d{2}){1,2}([.,]\\d{1,3})?>", "")
    t = t.replacingOccurrences(of: "\\N", with: "\n").replacingOccurrences(of: "\\n", with: "\n")
      .replacingOccurrences(of: "\\h", with: " ")
    t = Kana.normalize(decodeEntities(t))
    return t.components(separatedBy: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
      .filter { !$0.isEmpty }.joined(separator: "\n")
  }

  static func finish(
    _ raw: [(Int, Int, String)], clean: (String) -> String, warnings: inout [String]
  ) -> [SubtitleCue] {
    var cues: [SubtitleCue] = []
    for (s, e, body) in raw {
      if e <= s {
        warnings.append("skipped cue with end <= start at \(s) ms")
        continue
      }
      let text = clean(body)
      if text.isEmpty { continue }
      cues.append(SubtitleCue(index: cues.count, startMs: s, endMs: e, text: text))
    }
    return sortAndIndex(cues)
  }

  /// Stable sort by start time and re-index.
  static func sortAndIndex(_ cues: [SubtitleCue]) -> [SubtitleCue] {
    let sorted = cues.enumerated().sorted { a, b in
      a.element.startMs != b.element.startMs
        ? a.element.startMs < b.element.startMs : a.offset < b.offset
    }.map(\.element)
    return sorted.enumerated().map { i, c in
      var c = c
      c.index = i
      return c
    }
  }

  // MARK: - SRT

  /// Parses SubRip. Tolerates CRLF, missing indexes/blank lines, `.` millis and overlaps.
  public static func parseSRT(_ text: String) -> SubtitleTrack {
    let ls = lines(text)
    var warnings: [String] = []
    var raw: [(Int, Int, String)] = []
    var i = 0
    while i < ls.count {
      guard let (s, e) = parseTiming(ls[i]) else {
        i += 1
        continue
      }
      i += 1
      var body: [String] = []
      while i < ls.count {
        let line = ls[i]
        if line.trimmingCharacters(in: .whitespaces).isEmpty || parseTiming(line) != nil { break }
        // A bare number followed by a timing line is the next cue's index.
        if line.trimmingCharacters(in: .whitespaces).allSatisfy(\.isNumber), i + 1 < ls.count,
          parseTiming(ls[i + 1]) != nil
        {
          break
        }
        body.append(line)
        i += 1
      }
      raw.append((s, e, body.joined(separator: "\n")))
    }
    if raw.isEmpty { warnings.append("no SRT cues found") }
    return SubtitleTrack(
      format: .srt, cues: finish(raw, clean: stripHTML, warnings: &warnings), warnings: warnings)
  }

  // MARK: - WebVTT

  /// Parses WebVTT; NOTE/STYLE/REGION blocks and cue identifiers/settings are ignored.
  public static func parseVTT(_ text: String) -> SubtitleTrack {
    let ls = lines(text)
    var warnings: [String] = []
    if !(ls.first ?? "").hasPrefix("WEBVTT") { warnings.append("missing WEBVTT header") }
    var raw: [(Int, Int, String)] = []
    var i = 0
    while i < ls.count {
      while i < ls.count && ls[i].trimmingCharacters(in: .whitespaces).isEmpty { i += 1 }
      var block: [String] = []
      while i < ls.count && !ls[i].trimmingCharacters(in: .whitespaces).isEmpty {
        block.append(ls[i])
        i += 1
      }
      guard let first = block.first else { break }
      if ["WEBVTT", "NOTE", "STYLE", "REGION"].contains(where: {
        first == $0 || first.hasPrefix($0 + " ") || first.hasPrefix($0 + "\t")
      }) {
        continue
      }
      let timingAt =
        parseTiming(first) != nil ? 0 : (block.count > 1 && parseTiming(block[1]) != nil ? 1 : -1)
      guard timingAt >= 0, let (s, e) = parseTiming(block[timingAt]) else {
        warnings.append("skipped block without timing: \(first.prefix(40))")
        continue
      }
      raw.append((s, e, block[(timingAt + 1)...].joined(separator: "\n")))
    }
    if raw.isEmpty { warnings.append("no VTT cues found") }
    return SubtitleTrack(
      format: .vtt, cues: finish(raw, clean: stripHTML, warnings: &warnings), warnings: warnings)
  }

  // MARK: - ASS / SSA

  struct AssScan {
    var text = ""
    var posX: Double?
    var posY: Double?
    var isDrawing = false
  }

  /// Removes override blocks, handles `\N`/`\n`/`\h`, drops `\p1` drawings and extracts `\pos`.
  static func scanAss(_ raw: String) -> AssScan {
    var scan = AssScan()
    var out = ""
    var drawing = false
    let chars = Array(raw)
    var i = 0
    while i < chars.count {
      let ch = chars[i]
      if ch == "{" {
        guard let close = chars[i...].firstIndex(of: "}") else { break }
        let block = String(chars[(i + 1)..<close])
        if scan.posX == nil, let r = block.range(of: "\\pos(") {
          let args = block[r.upperBound...].prefix(while: { $0 != ")" }).split(separator: ",")
          if args.count >= 2, let x = Double(args[0].trimmingCharacters(in: .whitespaces)),
            let y = Double(args[1].trimmingCharacters(in: .whitespaces))
          {
            scan.posX = x
            scan.posY = y
          }
        }
        if let pr = block.range(of: "\\p", options: .backwards) {
          let digits = block[pr.upperBound...].prefix(while: \.isNumber)
          if !digits.isEmpty, let n = Int(digits) {
            drawing = n > 0
            if drawing { scan.isDrawing = true }
          }
        }
        i = close + 1
        continue
      }
      if ch == "\\" && i + 1 < chars.count {
        let n = chars[i + 1]
        if n == "N" || n == "n" {
          if !drawing { out.append("\n") }
          i += 2
          continue
        }
        if n == "h" {
          if !drawing { out.append(" ") }
          i += 2
          continue
        }
      }
      if !drawing { out.append(ch) }
      i += 1
    }
    scan.text = Kana.normalize(out).components(separatedBy: "\n").map {
      $0.trimmingCharacters(in: .whitespaces)
    }
    .filter { !$0.isEmpty }.joined(separator: "\n")
    return scan
  }

  /// Plain text of an ASS event payload.
  public static func stripAssTags(_ raw: String) -> String { scanAss(raw).text }

  private static let defaultEventFormat = [
    "layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text",
  ]

  /// Parses an ASS / SSA script (`[Script Info]` PlayRes, `[Events]` with `Format:` order).
  /// Comments and vector drawings are skipped.
  public static func parseASS(_ text: String) -> SubtitleTrack {
    var warnings: [String] = []
    var section = ""
    var resX: Double?
    var resY: Double?
    var title: String?
    var format = defaultEventFormat
    var cues: [SubtitleCue] = []
    for line in lines(text) {
      let t = line.trimmingCharacters(in: .whitespaces)
      if t.isEmpty || t.hasPrefix(";") { continue }
      if t.hasPrefix("[") && t.hasSuffix("]") {
        section = String(t.dropFirst().dropLast()).trimmingCharacters(in: .whitespaces).lowercased()
        continue
      }
      guard let colon = t.firstIndex(of: ":") else { continue }
      let key = t[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
      let value = String(t[t.index(after: colon)...].drop(while: { $0 == " " }))
      if section == "script info" {
        if key == "playresx" { resX = Double(value.trimmingCharacters(in: .whitespaces)) }
        if key == "playresy" { resY = Double(value.trimmingCharacters(in: .whitespaces)) }
        if key == "title", !value.isEmpty { title = value }
      } else if section == "events" {
        if key == "format" {
          format = value.split(separator: ",").map {
            $0.trimmingCharacters(in: .whitespaces).lowercased()
          }
        } else if key == "dialogue" {
          var cells: [String] = []
          var rest = Substring(value)
          for _ in 0..<(format.count - 1) {
            guard let comma = rest.firstIndex(of: ",") else { break }
            cells.append(String(rest[..<comma]))
            rest = rest[rest.index(after: comma)...]
          }
          cells.append(String(rest))
          func col(_ name: String) -> String? {
            guard let idx = format.firstIndex(of: name), idx < cells.count else { return nil }
            return cells[idx]
          }
          guard let s = col("start").flatMap(parseClock), let e = col("end").flatMap(parseClock),
            e > s
          else {
            warnings.append("skipped event with bad timing: \(value.prefix(40))")
            continue
          }
          let scan = scanAss(col("text") ?? "")
          if scan.isDrawing || scan.text.isEmpty { continue }
          let (px, py) = resolvePlayRes(resX, resY)
          let layer = Int(col("layer")?.trimmingCharacters(in: .whitespaces) ?? "") ?? 0
          let name = col("name")?.trimmingCharacters(in: .whitespaces)
          cues.append(
            SubtitleCue(
              index: cues.count, startMs: s, endMs: e, text: scan.text,
              style: col("style")?.trimmingCharacters(in: .whitespaces),
              actor: (name?.isEmpty ?? true) ? nil : name, posX: scan.posX.map { $0 / px },
              posY: scan.posY.map { $0 / py }, layer: layer))
        }
      }
    }
    if cues.isEmpty { warnings.append("no ASS dialogue events found") }
    return SubtitleTrack(format: .ass, cues: sortAndIndex(cues), title: title, warnings: warnings)
  }

  /// libass PlayRes defaults.
  static func resolvePlayRes(_ x: Double?, _ y: Double?) -> (Double, Double) {
    if let x = x, let y = y, x > 0, y > 0 { return (x, y) }
    if let x = x, x > 0 { return (x, x == 1280 ? 1024 : x * 3 / 4) }
    if let y = y, y > 0 { return (y * 4 / 3, y) }
    return (384, 288)
  }

  // MARK: - Karaoke per-character merging

  /// Folds ASS per-character karaoke events (one `\pos`-positioned grapheme per event, e.g. OP/ED
  /// lyrics) back into whole lines for the transcript (port of Fushi `mergePerCharacterCueGroups`).
  public static func mergePerCharacterCues(_ cues: [SubtitleCue]) -> [SubtitleCue] {
    var out: [SubtitleCue] = []
    var i = 0
    while i < cues.count {
      let head = cues[i]
      guard head.posX != nil, let hy = head.posY, head.text.count == 1 else {
        out.append(head)
        i += 1
        continue
      }
      var group = [head]
      var liveStart = head.startMs
      var liveEnd = head.endMs
      var j = i + 1
      while j < cues.count {
        let c = cues[j]
        guard c.posX != nil, let cy = c.posY, c.text.count == 1, c.layer == head.layer,
          abs(cy - hy) <= 0.001, c.startMs < liveEnd, c.endMs > liveStart
        else { break }
        liveStart = max(liveStart, c.startMs)
        liveEnd = min(liveEnd, c.endMs)
        group.append(c)
        j += 1
      }
      if group.count >= 2 {
        let text = group.sorted { ($0.posX ?? 0) < ($1.posX ?? 0) }.map(\.text).joined()
        out.append(
          SubtitleCue(
            index: head.index, startMs: group.map(\.startMs).min() ?? head.startMs,
            endMs: group.map(\.endMs).max() ?? head.endMs, text: text, style: head.style,
            actor: head.actor,
            layer: head.layer))
        i = j
      } else {
        out.append(head)
        i += 1
      }
    }
    return sortAndIndex(out)
  }
}
