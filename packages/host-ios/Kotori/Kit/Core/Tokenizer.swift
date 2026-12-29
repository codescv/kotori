import CoreFoundation
import Foundation

/// A token of Japanese text with its character range and kana reading.
public struct Token: Hashable, Identifiable, Sendable {
  public var id: Int { start }
  public let surface: String
  /// Offset in Characters from the start of the text.
  public let start: Int
  public var length: Int { surface.count }
  public var end: Int { start + length }
  /// Hiragana reading of the surface (empty for punctuation / Latin).
  public let reading: String
  /// Dictionary form when the token was matched against the dictionary.
  public let lemma: String?
  /// Whether this token contains Japanese script and can be looked up.
  public var isWord: Bool { Kana.containsJapanese(surface) || surface.contains(where: \.isLetter) }

  public init(surface: String, start: Int, reading: String, lemma: String? = nil) {
    self.surface = surface
    self.start = start
    self.reading = reading
    self.lemma = lemma
  }

  /// Okurigana-aligned furigana for the token.
  public var ruby: [RubySegment] {
    guard Kana.containsKanji(surface), !reading.isEmpty else { return [RubySegment(base: surface)] }
    return Furigana.align(surface: surface, reading: reading)
  }
}

/// Japanese morphological tokenizer combining Apple's `CFStringTokenizer` (ja locale with
/// Latin transcription → hiragana readings) with deinflected longest-match dictionary
/// segmentation, so inflected verbs such as `食べさせられなかった` become a single word token.
public final class JapaneseTokenizer: @unchecked Sendable {
  public let dictionary: DictionaryStore?

  public init(dictionary: DictionaryStore? = nil) {
    self.dictionary = dictionary
  }

  /// Raw system tokens (Character offsets) with ICU readings.
  public func systemTokens(_ text: String) -> [Token] {
    guard !text.isEmpty else { return [] }
    let cf = text as CFString
    let length = CFStringGetLength(cf)
    let locale = Locale(identifier: "ja_JP") as CFLocale
    guard
      let tokenizer = CFStringTokenizerCreate(
        nil, cf, CFRangeMake(0, length), kCFStringTokenizerUnitWordBoundary, locale)
    else {
      return [Token(surface: text, start: 0, reading: "")]
    }
    let utf16ToChar = JapaneseTokenizer.utf16ToCharacterMap(text)
    let ns = text as NSString
    var tokens: [Token] = []
    while true {
      let type = CFStringTokenizerAdvanceToNextToken(tokenizer)
      if type.isEmpty { break }
      let range = CFStringTokenizerGetCurrentTokenRange(tokenizer)
      guard range.location != kCFNotFound, range.length > 0 else { continue }
      let surface = ns.substring(with: NSRange(location: range.location, length: range.length))
      var reading = ""
      if Kana.isAllKana(surface) {
        reading = Kana.toHiragana(surface)
      } else if Kana.containsKanji(surface),
        let latin = CFStringTokenizerCopyCurrentTokenAttribute(
          tokenizer, kCFStringTokenizerAttributeLatinTranscription) as? String
      {
        let hira = Kana.latinToHiragana(latin)
        if Kana.isAllKana(hira) { reading = hira }
      }
      let startChar = utf16ToChar[min(range.location, utf16ToChar.count - 1)]
      tokens.append(Token(surface: surface, start: startChar, reading: reading))
    }
    return JapaneseTokenizer.fillGaps(tokens, text: text)
  }

  /// Tokenizes `text`, preferring the longest deinflected dictionary match at each position.
  public func tokenize(_ text: String) -> [Token] {
    let sys = systemTokens(text)
    guard let dictionary = dictionary else { return sys }
    let chars = Array(text)
    var out: [Token] = []
    var sysIndex = 0
    var pos = 0
    while pos < chars.count {
      while sysIndex < sys.count && sys[sysIndex].end <= pos { sysIndex += 1 }
      let sysToken = sysIndex < sys.count ? sys[sysIndex] : nil
      let sysEnd = sysToken.map { max($0.end, pos + 1) } ?? chars.count
      let ch = chars[pos]
      if Kana.isKana(ch) || Kana.isKanji(ch) {
        let window = String(chars[pos..<min(chars.count, pos + 16)])
        if let match = dictionary.longestMatch(window),
          pos + match.length >= sysEnd
            || (sysToken?.start ?? pos) < pos
        {
          let surface = String(chars[pos..<(pos + match.length)])
          let reading = JapaneseTokenizer.surfaceReading(
            surface: surface, lemma: match.entry.expression, lemmaReading: match.entry.reading)
          out.append(
            Token(surface: surface, start: pos, reading: reading, lemma: match.entry.expression))
          pos += match.length
          continue
        }
      }
      // Fall back to the system token (or its remainder when a dictionary match split it).
      let start = pos
      let end = min(sysEnd, chars.count)
      let surface = String(chars[start..<end])
      var reading = sysToken?.reading ?? ""
      if let t = sysToken, t.start != start {
        reading = Kana.isAllKana(surface) ? Kana.toHiragana(surface) : ""
      }
      if reading.isEmpty && Kana.isAllKana(surface) { reading = Kana.toHiragana(surface) }
      out.append(Token(surface: surface, start: start, reading: reading, lemma: nil))
      pos = end
    }
    return out
  }

  /// Reading of an inflected `surface` given its dictionary form and that form's reading.
  ///
  /// `食べさせられなかった` / `食べる` / `たべる` → `たべさせられなかった`.
  public static func surfaceReading(surface: String, lemma: String, lemmaReading: String) -> String
  {
    if surface == lemma { return lemmaReading }
    if Kana.isAllKana(surface) { return Kana.toHiragana(surface) }
    // カ変 来る: the stem reading depends on the following kana.
    if lemma == "来る", surface.hasPrefix("来") {
      let rest = String(surface.dropFirst())
      let next = rest.first.map(String.init) ?? ""
      let stem: String
      switch next {
      case "な", "よ", "さ", "ら", "い": stem = "こ"
      case "れ": stem = "く"
      default: stem = "き"
      }
      return stem + Kana.toHiragana(rest)
    }
    let s = Array(surface)
    let l = Array(lemma)
    var common = 0
    while common < s.count && common < l.count && s[common] == l[common] { common += 1 }
    let lemmaTail = String(l[common...])
    let surfaceTail = String(s[common...])
    let hiraLemmaReading = Kana.toHiragana(lemmaReading)
    let hiraTail = Kana.toHiragana(lemmaTail)
    guard hiraLemmaReading.hasSuffix(hiraTail), !Kana.containsKanji(surfaceTail) else {
      return ""
    }
    let stem = String(hiraLemmaReading.dropLast(hiraTail.count))
    return stem + Kana.toHiragana(surfaceTail)
  }

  /// Maps each UTF-16 offset to the Character index containing it.
  static func utf16ToCharacterMap(_ text: String) -> [Int] {
    var map: [Int] = []
    map.reserveCapacity(text.utf16.count + 1)
    var charIndex = 0
    for ch in text {
      for _ in 0..<ch.utf16.count { map.append(charIndex) }
      charIndex += 1
    }
    map.append(charIndex)
    return map
  }

  /// Inserts tokens for any untokenized gaps (spaces, punctuation) so tokens tile the text.
  static func fillGaps(_ tokens: [Token], text: String) -> [Token] {
    let chars = Array(text)
    var out: [Token] = []
    var pos = 0
    for t in tokens.sorted(by: { $0.start < $1.start }) where t.start >= pos {
      if t.start > pos {
        out.append(Token(surface: String(chars[pos..<t.start]), start: pos, reading: ""))
      }
      let end = min(chars.count, t.start + t.length)
      out.append(Token(surface: String(chars[t.start..<end]), start: t.start, reading: t.reading))
      pos = end
    }
    if pos < chars.count {
      out.append(Token(surface: String(chars[pos...]), start: pos, reading: ""))
    }
    return out
  }

  /// Full-sentence hiragana reading (for TTS / cards).
  public func reading(of text: String) -> String {
    return tokenize(text).map { $0.reading.isEmpty ? $0.surface : $0.reading }.joined()
  }
}
