import Foundation

/// A dictionary headword with its senses.
public struct DictionaryEntry: Hashable, Codable, Identifiable, Sendable {
  public var id: Int64
  public let expression: String
  public let reading: String
  /// Space-separated JMdict-style part-of-speech codes (`v1`, `v5k`, `adj-i`, `n`, `vs` …).
  public let partsOfSpeech: String
  public let glosses: [String]
  public let score: Int
  public let dictionary: String

  public init(
    id: Int64 = 0, expression: String, reading: String, partsOfSpeech: String, glosses: [String],
    score: Int = 0, dictionary: String = StarterDictionary.title
  ) {
    self.id = id
    self.expression = expression
    self.reading = reading.isEmpty ? expression : reading
    self.partsOfSpeech = partsOfSpeech
    self.glosses = glosses
    self.score = score
    self.dictionary = dictionary
  }
}

/// Pitch accent downstep positions for an (expression, reading) pair.
public struct PitchEntry: Hashable, Codable, Sendable {
  public let expression: String
  public let reading: String
  public let positions: [Int]
}

/// A kanji character entry (KANJIDIC-style).
public struct KanjiEntry: Hashable, Codable, Sendable {
  public let character: String
  public let onyomi: [String]
  public let kunyomi: [String]
  public let meanings: [String]
  public let strokeCount: Int?

  public init(
    character: String, onyomi: [String], kunyomi: [String], meanings: [String], strokeCount: Int?
  ) {
    self.character = character
    self.onyomi = onyomi
    self.kunyomi = kunyomi
    self.meanings = meanings
    self.strokeCount = strokeCount
  }
}

/// An imported dictionary's metadata.
public struct DictionaryInfo: Hashable, Codable, Identifiable, Sendable {
  public let id: Int64
  public let title: String
  public let revision: String
  public let termCount: Int
  public let kanjiCount: Int
  public let metaCount: Int
}

/// A Yomitan-style lookup result for text at a cursor.
public struct LookupResult: Hashable, Identifiable, Sendable {
  public var id: String { "\(entry.id)-\(matchedLength)" }
  /// The matched surface text (e.g. `食べさせられなかった`).
  public let surface: String
  public let matchedLength: Int
  public let entry: DictionaryEntry
  /// Deinflection reasons, surface → lemma (e.g. `["past", "negative", "passive", "causative"]`).
  public let reasons: [String]
  public let pitches: [Int]
  public let frequency: Int?
  public let kanji: [KanjiEntry]

  /// Okurigana-aligned furigana for the headword.
  public var headwordRuby: [RubySegment] {
    Furigana.align(surface: entry.expression, reading: entry.reading)
  }

  /// Pitch-accent graphs for each known downstep.
  public var pitchPatterns: [PitchAccentPattern] {
    pitches.map { PitchAccent.pattern(reading: entry.reading, downstep: $0) }
  }
}
