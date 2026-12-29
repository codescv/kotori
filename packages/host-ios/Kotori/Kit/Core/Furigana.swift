import Foundation

/// One furigana unit: `base` text with an optional `ruby` reading (only on kanji-bearing bases).
public struct RubySegment: Hashable, Sendable, Codable {
  public let base: String
  public let ruby: String?

  public init(base: String, ruby: String? = nil) {
    self.base = base
    self.ruby = ruby
  }
}

/// Okurigana-aware furigana alignment.
///
/// `食べる` + `たべる` → `[食|た] [べる]`; `取り扱い` + `とりあつかい` → `[取|と] [り] [扱|あつか] [い]`.
/// Kana runs in the surface act as anchors that must match the reading exactly (katakana and
/// hiragana are treated as equal); kanji runs absorb at least one reading character with
/// backtracking. When no alignment exists the whole surface receives the whole reading.
public enum Furigana {
  private struct Run {
    let text: String
    let isKanji: Bool
  }

  private static func runs(_ surface: String) -> [Run] {
    var out: [Run] = []
    var current = ""
    var currentKanji: Bool?
    for ch in surface {
      let k = Kana.isKanji(ch)
      if let ck = currentKanji, ck != k {
        out.append(Run(text: current, isKanji: ck))
        current = ""
      }
      current.append(ch)
      currentKanji = k
    }
    if let ck = currentKanji, !current.isEmpty { out.append(Run(text: current, isKanji: ck)) }
    return out
  }

  /// Aligns `reading` (kana) onto `surface`, returning ruby segments whose bases concatenate to
  /// `surface`.
  public static func align(surface: String, reading: String) -> [RubySegment] {
    guard !surface.isEmpty else { return [] }
    let hiraReading = Kana.toHiragana(reading)
    guard Kana.containsKanji(surface), !reading.isEmpty else {
      return [RubySegment(base: surface)]
    }
    if Kana.toHiragana(surface) == hiraReading { return [RubySegment(base: surface)] }
    let rs = runs(surface)
    let readingChars = Array(hiraReading)

    func solve(_ runIndex: Int, _ pos: Int) -> [RubySegment]? {
      if runIndex == rs.count { return pos == readingChars.count ? [] : nil }
      let run = rs[runIndex]
      if !run.isKanji {
        let normalized = Array(Kana.toHiragana(run.text))
        let end = pos + normalized.count
        guard end <= readingChars.count, Array(readingChars[pos..<end]) == normalized else {
          return nil
        }
        guard let rest = solve(runIndex + 1, end) else { return nil }
        return [RubySegment(base: run.text)] + rest
      }
      // Kanji run: try every reading length ≥ 1, preferring lengths that let the rest match.
      let remainingRuns = rs.count - runIndex - 1
      let maxEnd = readingChars.count - (remainingRuns > 0 ? 1 : 0)
      if pos + 1 > maxEnd && remainingRuns > 0 { return nil }
      if remainingRuns == 0 {
        guard pos < readingChars.count else { return nil }
        return [RubySegment(base: run.text, ruby: String(readingChars[pos...]))]
      }
      var end = pos + 1
      while end <= maxEnd {
        if let rest = solve(runIndex + 1, end) {
          return [RubySegment(base: run.text, ruby: String(readingChars[pos..<end]))] + rest
        }
        end += 1
      }
      return nil
    }

    if let solved = solve(0, 0) { return solved }
    return [RubySegment(base: surface, ruby: hiraReading)]
  }

  /// Anki-style bracket furigana: `食[た]べる`, with a leading space separating consecutive units.
  public static func ankiBracket(_ segments: [RubySegment]) -> String {
    var out = ""
    for (i, seg) in segments.enumerated() {
      if let ruby = seg.ruby {
        if i > 0 { out += " " }
        out += "\(seg.base)[\(ruby)]"
      } else {
        out += seg.base
      }
    }
    return out
  }

  /// HTML `<ruby>` markup for the given segments.
  public static func rubyHTML(_ segments: [RubySegment]) -> String {
    return segments.map { seg in
      if let ruby = seg.ruby {
        return "<ruby>\(escapeHTML(seg.base))<rt>\(escapeHTML(ruby))</rt></ruby>"
      }
      return escapeHTML(seg.base)
    }.joined()
  }

  static func escapeHTML(_ s: String) -> String {
    return s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(
      of: "<", with: "&lt;"
    )
    .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
  }
}
