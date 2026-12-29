import Foundation
import SwiftUI

/// User-configurable settings, persisted as JSON in Application Support.
public struct KotoriSettings: Codable, Equatable, Sendable {
  public var ai = AISettings()
  public var anki = AnkiConnectConfig()
  public var scheduler: SchedulerKind = .fsrs
  public var desiredRetention: Double = 0.9
  public var newCardsPerDay: Int = 20
  public var showFurigana = true
  public var autoPause = false
  public var autoPauseOnLookup = true
  public var subtitleFontSize: Double = 24
  public var showSecondarySubtitle = true
  public var speechRate: Double = 0.45
  public var mangaRightToLeft = true
  public var mangaSpreadOnWideScreens = true
  public var mangaCoverAlone = true

  public init() {}
}

/// App-wide services shared by all screens.
@MainActor
public final class KotoriEnvironment: ObservableObject {
  public let dictionary: DictionaryStore
  public let tokenizer: JapaneseTokenizer
  public let cards: CardStore
  public let aiCache: AIExplanationCache
  public let speech = SpeechService()
  public let documentsURL: URL
  public let mediaURL: URL

  @Published public var settings: KotoriSettings {
    didSet { saveSettings() }
  }
  @Published public var dictionaries: [DictionaryInfo] = []
  @Published public var cardStats = CardStore.Stats(total: 0, new: 0, due: 0, reviewedToday: 0)
  @Published public var toast: String?

  private let settingsURL: URL

  public init(baseDirectory: URL? = nil) {
    let fm = FileManager.default
    let support =
      baseDirectory
      ?? (fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? fm.temporaryDirectory)
      .appendingPathComponent("Kotori", isDirectory: true)
    try? fm.createDirectory(at: support, withIntermediateDirectories: true)
    documentsURL = fm.urls(for: .documentDirectory, in: .userDomainMask).first ?? support
    mediaURL = support.appendingPathComponent("media", isDirectory: true)
    try? fm.createDirectory(at: mediaURL, withIntermediateDirectories: true)
    settingsURL = support.appendingPathComponent("settings.json")
    if let data = try? Data(contentsOf: settingsURL),
      let s = try? JSONDecoder().decode(KotoriSettings.self, from: data)
    {
      settings = s
    } else {
      settings = KotoriSettings()
    }
    let dictPath = support.appendingPathComponent("dictionaries.sqlite").path
    let userPath = support.appendingPathComponent("kotori.sqlite").path
    // Fall back to in-memory databases so the app always launches.
    dictionary = (try? DictionaryStore(path: dictPath)) ?? (try! DictionaryStore(path: ":memory:"))
    let userDB = (try? SQLiteDatabase(path: userPath)) ?? (try! SQLiteDatabase(path: ":memory:"))
    cards = (try? CardStore(db: userDB)) ?? (try! CardStore(db: SQLiteDatabase(path: ":memory:")))
    aiCache =
      (try? AIExplanationCache(db: userDB))
      ?? (try! AIExplanationCache(db: SQLiteDatabase(path: ":memory:")))
    tokenizer = JapaneseTokenizer(dictionary: dictionary)
    try? dictionary.installStarterDictionaryIfNeeded()
    refreshDictionaries()
    refreshStats()
  }

  private func saveSettings() {
    if let data = try? JSONEncoder().encode(settings) {
      try? data.write(to: settingsURL, options: .atomic)
    }
  }

  public var scheduler: Scheduler {
    Scheduler(kind: settings.scheduler, fsrs: FSRS(requestRetention: settings.desiredRetention))
  }

  public func refreshDictionaries() {
    dictionaries = (try? dictionary.dictionaries()) ?? []
  }

  public func refreshStats() {
    if let s = try? cards.stats() { cardStats = s }
  }

  public func showToast(_ message: String) {
    toast = message
    Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 2_500_000_000)
      if self?.toast == message { self?.toast = nil }
    }
  }

  /// Looks up `text` off the main thread.
  public func lookup(_ text: String) async -> [LookupResult] {
    let store = dictionary
    return await Task.detached(priority: .userInitiated) {
      (try? store.lookup(text)) ?? []
    }.value
  }

  /// Tokenizes `text` off the main thread.
  public func tokenize(_ text: String) async -> [Token] {
    let tokenizer = self.tokenizer
    return await Task.detached(priority: .userInitiated) { tokenizer.tokenize(text) }.value
  }

  /// Mines a card from a lookup result.
  @discardableResult
  public func mine(
    _ result: LookupResult, sentence: String, translation: String = "", source: String = "",
    mediaStartMs: Int? = nil, mediaEndMs: Int? = nil, audioFile: String? = nil
  ) -> Flashcard? {
    let card = Flashcard(
      expression: result.entry.expression, reading: result.entry.reading,
      meaning: result.entry.glosses.prefix(4).joined(separator: "; "), sentence: sentence,
      sentenceTranslation: translation, pitch: result.pitches,
      partsOfSpeech: result.entry.partsOfSpeech,
      sourceTitle: source, mediaStartMs: mediaStartMs, mediaEndMs: mediaEndMs, audioFile: audioFile)
    do {
      let id = try cards.add(card)
      refreshStats()
      showToast("Mined 「\(card.expression)」")
      var saved = card
      saved.id = id
      return saved
    } catch {
      showToast("Could not save card: \(error)")
      return nil
    }
  }

  /// AI breakdown with local caching.
  public func explain(_ sentence: String, context: [String] = []) async throws -> GrammarBreakdown {
    let client = AIExplanationClient(settings: settings.ai)
    let key = client.cacheKey(sentence: sentence)
    if let cached = aiCache.get(key) { return cached }
    let result = try await client.explain(sentence: sentence, context: context)
    try? aiCache.put(key, result)
    return result
  }

  /// Imports a dictionary file (Yomitan zip / JSON / SQLite) off the main thread.
  public func importDictionary(at url: URL) async {
    let store = dictionary
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    do {
      let info = try await Task.detached(priority: .userInitiated) {
        try DictionaryImporter(store: store).importFile(at: url)
      }.value
      refreshDictionaries()
      showToast("Imported \(info.title): \(info.termCount) terms, \(info.kanjiCount) kanji")
    } catch {
      showToast("Import failed: \(error)")
    }
  }

  /// Copies a security-scoped file into the app's media folder (for persistent access).
  public func importToMedia(_ url: URL) throws -> URL {
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    let dest = mediaURL.appendingPathComponent(url.lastPathComponent)
    if dest.standardizedFileURL == url.standardizedFileURL { return dest }
    try? FileManager.default.removeItem(at: dest)
    try FileManager.default.copyItem(at: url, to: dest)
    return dest
  }
}
