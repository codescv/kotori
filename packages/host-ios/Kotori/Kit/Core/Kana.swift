import Foundation

/// Japanese script classification and kana conversion helpers.
public enum Kana {
  /// Whether `scalar` is a CJK ideograph (kanji), including the iteration mark 々 and ヶ.
  public static func isKanji(_ scalar: Unicode.Scalar) -> Bool {
    switch scalar.value {
    case 0x4E00...0x9FFF, 0x3400...0x4DBF, 0xF900...0xFAFF, 0x20000...0x2A6DF, 0x3005, 0x3006,
      0x30F6, 0x3007:
      return true
    default:
      return false
    }
  }

  public static func isHiragana(_ scalar: Unicode.Scalar) -> Bool {
    return (0x3041...0x309F).contains(scalar.value)
  }

  public static func isKatakana(_ scalar: Unicode.Scalar) -> Bool {
    return (0x30A0...0x30FF).contains(scalar.value) || (0x31F0...0x31FF).contains(scalar.value)
  }

  public static func isKana(_ scalar: Unicode.Scalar) -> Bool {
    return isHiragana(scalar) || isKatakana(scalar)
  }

  public static func isKanji(_ ch: Character) -> Bool {
    guard let s = ch.unicodeScalars.first else { return false }
    return isKanji(s)
  }

  public static func isKana(_ ch: Character) -> Bool {
    guard let s = ch.unicodeScalars.first else { return false }
    return isKana(s)
  }

  public static func isHiragana(_ ch: Character) -> Bool {
    guard let s = ch.unicodeScalars.first else { return false }
    return isHiragana(s)
  }

  public static func isKatakana(_ ch: Character) -> Bool {
    guard let s = ch.unicodeScalars.first else { return false }
    return isKatakana(s)
  }

  /// Whether `text` contains any kanji.
  public static func containsKanji(_ text: String) -> Bool {
    return text.unicodeScalars.contains(where: isKanji)
  }

  /// Whether every character of `text` is kana (or the long vowel mark).
  public static func isAllKana(_ text: String) -> Bool {
    return !text.isEmpty && text.unicodeScalars.allSatisfy { isKana($0) }
  }

  /// Whether `text` contains any Japanese script (kana or kanji).
  public static func containsJapanese(_ text: String) -> Bool {
    return text.unicodeScalars.contains { isKana($0) || isKanji($0) }
  }

  /// Katakana → hiragana (ァ..ヶ → ぁ..ゖ). The long vowel mark ー is preserved.
  public static func toHiragana(_ text: String) -> String {
    var out = String.UnicodeScalarView()
    for s in text.unicodeScalars {
      if (0x30A1...0x30F6).contains(s.value), let h = Unicode.Scalar(s.value - 0x60) {
        out.append(h)
      } else {
        out.append(s)
      }
    }
    return String(out)
  }

  /// Hiragana → katakana (ぁ..ゖ → ァ..ヶ).
  public static func toKatakana(_ text: String) -> String {
    var out = String.UnicodeScalarView()
    for s in text.unicodeScalars {
      if (0x3041...0x3096).contains(s.value), let k = Unicode.Scalar(s.value + 0x60) {
        out.append(k)
      } else {
        out.append(s)
      }
    }
    return String(out)
  }

  /// Normalises half-width katakana and decomposed voicing marks to standard full-width kana.
  public static func normalize(_ text: String) -> String {
    var result = ""
    var buffer = ""
    func flush() {
      if !buffer.isEmpty {
        result += buffer.applyingTransform(.fullwidthToHalfwidth, reverse: true) ?? buffer
        buffer = ""
      }
    }
    for s in text.unicodeScalars {
      if (0xFF61...0xFF9F).contains(s.value) {
        buffer.unicodeScalars.append(s)
      } else {
        flush()
        result.unicodeScalars.append(s)
      }
    }
    flush()
    return result.precomposedStringWithCanonicalMapping
  }

  private static let smallKana: Set<Character> = [
    "ゃ", "ゅ", "ょ", "ぁ", "ぃ", "ぅ", "ぇ", "ぉ", "ゎ", "ャ", "ュ", "ョ", "ァ", "ィ", "ゥ", "ェ", "ォ", "ヮ",
  ]

  /// Splits a kana reading into morae: small ゃゅょぁぃぅぇぉゎ attach to the preceding kana;
  /// っ, ん and ー each count as their own mora.
  public static func morae(_ reading: String) -> [String] {
    var result: [String] = []
    for ch in reading {
      if smallKana.contains(ch), let last = result.last {
        result[result.count - 1] = last + String(ch)
      } else {
        result.append(String(ch))
      }
    }
    return result
  }

  /// Converts a romaji (Latin) transcription to hiragana using Apple's ICU transform.
  public static func latinToHiragana(_ latin: String) -> String {
    let mutable = NSMutableString(string: latin.lowercased())
    CFStringTransform(mutable, nil, kCFStringTransformLatinHiragana, false)
    return mutable as String
  }

  /// Converts kana to Hepburn-ish romaji using Apple's ICU transform.
  public static func toRomaji(_ kana: String) -> String {
    let mutable = NSMutableString(string: kana)
    CFStringTransform(mutable, nil, kCFStringTransformToLatin, false)
    CFStringTransform(mutable, nil, kCFStringTransformStripCombiningMarks, false)
    return mutable as String
  }
}
