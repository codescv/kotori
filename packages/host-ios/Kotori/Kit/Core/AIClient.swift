import Foundation

/// LLM provider for AI grammar breakdowns.
public enum AIProvider: String, Codable, CaseIterable, Sendable {
  case gemini = "Gemini"
  case openAICompatible = "OpenAI-compatible"
}

/// AI client settings (matching Kotori / wa2port: API key + custom base URL / proxy).
public struct AISettings: Codable, Hashable, Sendable {
  public var provider: AIProvider = .gemini
  public var apiKey: String = ""
  /// Base URL; empty uses the provider default. Point this at a proxy to route requests.
  public var baseURL: String = ""
  public var model: String = "gemini-2.5-flash-lite"
  /// Target language for translations/explanations (`zh-CN`, `en`, …).
  public var language: String = "zh-CN"
  public var temperature: Double = 0.2
  public var timeoutSeconds: Double = 30

  public init() {}

  public var effectiveBaseURL: String {
    let trimmed = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty { return trimmed.hasSuffix("/") ? String(trimmed.dropLast()) : trimmed }
    switch provider {
    case .gemini: return "https://generativelanguage.googleapis.com"
    case .openAICompatible: return "https://api.openai.com/v1"
    }
  }

  public var isConfigured: Bool { !apiKey.isEmpty || !baseURL.isEmpty }
}

/// Structured clause-by-clause breakdown of one Japanese sentence.
public struct GrammarBreakdown: Codable, Hashable, Sendable {
  public struct Chunk: Codable, Hashable, Sendable {
    public var surface: String
    public var reading: String
    /// 📘 Dictionary / textbook form of the chunk.
    public var textbookForm: String
    /// 🔥 How the spoken form evolved from the textbook form (e.g. `ている → てる`).
    public var spokenEvolution: String?
    public var grammarPattern: String?
    public var role: String
    public var meaning: String
    public var nuance: String?

    public init(
      surface: String, reading: String = "", textbookForm: String = "",
      spokenEvolution: String? = nil,
      grammarPattern: String? = nil, role: String = "", meaning: String = "", nuance: String? = nil
    ) {
      self.surface = surface
      self.reading = reading
      self.textbookForm = textbookForm
      self.spokenEvolution = spokenEvolution
      self.grammarPattern = grammarPattern
      self.role = role
      self.meaning = meaning
      self.nuance = nuance
    }

    public init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      surface = (try? c.decode(String.self, forKey: .surface)) ?? ""
      reading = (try? c.decode(String.self, forKey: .reading)) ?? ""
      textbookForm = (try? c.decode(String.self, forKey: .textbookForm)) ?? ""
      spokenEvolution = GrammarBreakdown.nonEmpty(
        try? c.decode(String.self, forKey: .spokenEvolution))
      grammarPattern = GrammarBreakdown.nonEmpty(
        try? c.decode(String.self, forKey: .grammarPattern))
      role = (try? c.decode(String.self, forKey: .role)) ?? ""
      meaning = (try? c.decode(String.self, forKey: .meaning)) ?? ""
      nuance = GrammarBreakdown.nonEmpty(try? c.decode(String.self, forKey: .nuance))
    }
  }

  public struct Vocab: Codable, Hashable, Sendable {
    public var surface: String
    public var lemma: String
    public var reading: String
    public var partOfSpeech: String
    public var meaning: String
    public var conjugation: String?

    public init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      surface = (try? c.decode(String.self, forKey: .surface)) ?? ""
      lemma = (try? c.decode(String.self, forKey: .lemma)) ?? surface
      reading = (try? c.decode(String.self, forKey: .reading)) ?? ""
      partOfSpeech = (try? c.decode(String.self, forKey: .partOfSpeech)) ?? "other"
      meaning = (try? c.decode(String.self, forKey: .meaning)) ?? ""
      conjugation = GrammarBreakdown.nonEmpty(try? c.decode(String.self, forKey: .conjugation))
    }

    public init(
      surface: String, lemma: String, reading: String, partOfSpeech: String, meaning: String,
      conjugation: String? = nil
    ) {
      self.surface = surface
      self.lemma = lemma
      self.reading = reading
      self.partOfSpeech = partOfSpeech
      self.meaning = meaning
      self.conjugation = conjugation
    }
  }

  public struct Grammar: Codable, Hashable, Sendable {
    public var pattern: String
    public var explanation: String
    public var jlpt: String?

    public init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      pattern = (try? c.decode(String.self, forKey: .pattern)) ?? ""
      explanation = (try? c.decode(String.self, forKey: .explanation)) ?? ""
      jlpt = GrammarBreakdown.nonEmpty(try? c.decode(String.self, forKey: .jlpt))
    }

    public init(pattern: String, explanation: String, jlpt: String? = nil) {
      self.pattern = pattern
      self.explanation = explanation
      self.jlpt = jlpt
    }
  }

  public var sentence: String
  /// Natural translation.
  public var translation: String
  /// Literal (word-for-word) translation.
  public var literalTranslation: String?
  public var register: String?
  public var nuance: String?
  public var chunks: [Chunk]
  public var vocab: [Vocab]
  public var grammar: [Grammar]

  public init(
    sentence: String, translation: String, literalTranslation: String? = nil,
    register: String? = nil,
    nuance: String? = nil, chunks: [Chunk] = [], vocab: [Vocab] = [], grammar: [Grammar] = []
  ) {
    self.sentence = sentence
    self.translation = translation
    self.literalTranslation = literalTranslation
    self.register = register
    self.nuance = nuance
    self.chunks = chunks
    self.vocab = vocab
    self.grammar = grammar
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    sentence = (try? c.decode(String.self, forKey: .sentence)) ?? ""
    translation = (try? c.decode(String.self, forKey: .translation)) ?? ""
    literalTranslation = GrammarBreakdown.nonEmpty(
      try? c.decode(String.self, forKey: .literalTranslation))
    register = GrammarBreakdown.nonEmpty(try? c.decode(String.self, forKey: .register))
    nuance = GrammarBreakdown.nonEmpty(try? c.decode(String.self, forKey: .nuance))
    chunks = (try? c.decode([Chunk].self, forKey: .chunks)) ?? []
    vocab = (try? c.decode([Vocab].self, forKey: .vocab)) ?? []
    grammar = (try? c.decode([Grammar].self, forKey: .grammar)) ?? []
  }

  static func nonEmpty(_ s: String?) -> String? {
    guard let s = s?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
    return s
  }

  /// Character range of each chunk in `sentence` (sequential search), for highlight-on-tap.
  public func chunkRanges() -> [Range<Int>?] {
    let chars = Array(sentence)
    var cursor = 0
    return chunks.map { chunk in
      let target = Array(chunk.surface)
      guard !target.isEmpty, target.count <= chars.count else { return nil }
      var i = cursor
      while i + target.count <= chars.count {
        if Array(chars[i..<(i + target.count)]) == target {
          cursor = i + target.count
          return i..<(i + target.count)
        }
        i += 1
      }
      return nil
    }
  }

  /// Index of the chunk covering character `index` of the sentence (0ms re-selection on tap).
  public func chunkIndex(covering index: Int) -> Int? {
    return chunkRanges().firstIndex { $0?.contains(index) ?? false }
  }
}

public enum AIClientError: Error, Equatable, CustomStringConvertible {
  case notConfigured
  case invalidURL(String)
  case http(Int, String)
  case emptyResponse
  case invalidJSON(String)

  public var description: String {
    switch self {
    case .notConfigured: return "AI is not configured — add an API key or proxy URL in Settings."
    case .invalidURL(let u): return "Invalid AI endpoint URL: \(u)"
    case .http(let code, let body): return "AI request failed (HTTP \(code)): \(body.prefix(300))"
    case .emptyResponse: return "The model returned no content."
    case .invalidJSON(let s): return "Could not parse the model output: \(s.prefix(200))"
    }
  }
}

/// Builds prompts/requests for Gemini or OpenAI-compatible APIs and parses breakdowns.
public struct AIExplanationClient: Sendable {
  public static let promptVersion = "kotori-ios-v1"
  public var settings: AISettings

  public init(settings: AISettings) {
    self.settings = settings
  }

  public var languageName: String {
    switch settings.language.lowercased() {
    case let l where l.hasPrefix("zh"): return "Simplified Chinese"
    case let l where l.hasPrefix("ja"): return "Japanese"
    default: return "English"
    }
  }

  public func systemPrompt() -> String {
    return """
      You are Kotori, an expert Japanese teacher for anime/manga learners. Break the given Japanese \
      sentence into meaningful clause-level chunks in order. For each chunk give its surface text \
      (copied exactly from the sentence), kana reading, textbookForm (standard written/dictionary form), \
      spokenEvolution (how colloquial speech changed it, e.g. "ている → てる", or empty), grammarPattern, \
      role (topic, subject, predicate, modifier, particle, …), meaning and nuance. List vocab with surface, \
      lemma, reading (hiragana), partOfSpeech, meaning and conjugation. List grammar points with pattern, \
      explanation and JLPT level. Give both a natural translation and a literal translation. Write all \
      explanations and translations in \(languageName). Respond with JSON only, matching this shape: \
      {"translation":"","literalTranslation":"","register":"","nuance":"","chunks":[{"surface":"",\
      "reading":"","textbookForm":"","spokenEvolution":"","grammarPattern":"","role":"","meaning":"",\
      "nuance":""}],"vocab":[{"surface":"","lemma":"","reading":"","partOfSpeech":"","meaning":"",\
      "conjugation":""}],"grammar":[{"pattern":"","explanation":"","jlpt":""}]}
      """
  }

  public func userPrompt(sentence: String, context: [String]) -> String {
    var s = "Sentence: \(sentence)"
    if !context.isEmpty {
      s +=
        "\nSurrounding dialogue (for context only):\n"
        + context.map { "- \($0)" }.joined(separator: "\n")
    }
    return s
  }

  /// The HTTP request for explaining `sentence`.
  public func makeRequest(sentence: String, context: [String] = []) throws -> URLRequest {
    guard settings.isConfigured else { throw AIClientError.notConfigured }
    let base = settings.effectiveBaseURL
    let urlString: String
    var body: [String: Any]
    switch settings.provider {
    case .gemini:
      urlString = "\(base)/v1beta/models/\(settings.model):generateContent"
      body = [
        "systemInstruction": ["parts": [["text": systemPrompt()]]],
        "contents": [
          ["role": "user", "parts": [["text": userPrompt(sentence: sentence, context: context)]]]
        ],
        "generationConfig": [
          "temperature": settings.temperature, "responseMimeType": "application/json",
          "thinkingConfig": ["thinkingBudget": 0],
        ],
      ]
    case .openAICompatible:
      urlString = "\(base)/chat/completions"
      body = [
        "model": settings.model, "temperature": settings.temperature,
        "response_format": ["type": "json_object"],
        "messages": [
          ["role": "system", "content": systemPrompt()],
          ["role": "user", "content": userPrompt(sentence: sentence, context: context)],
        ],
      ]
    }
    guard let url = URL(string: urlString) else { throw AIClientError.invalidURL(urlString) }
    var req = URLRequest(url: url, timeoutInterval: settings.timeoutSeconds)
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if !settings.apiKey.isEmpty {
      switch settings.provider {
      case .gemini: req.setValue(settings.apiKey, forHTTPHeaderField: "x-goog-api-key")
      case .openAICompatible:
        req.setValue("Bearer \(settings.apiKey)", forHTTPHeaderField: "Authorization")
      }
    }
    req.httpBody = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
    return req
  }

  /// Extracts the model's text from a provider response body.
  public func extractText(_ data: Data) throws -> String {
    guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw AIClientError.invalidJSON(String(decoding: data, as: UTF8.self))
    }
    switch settings.provider {
    case .gemini:
      let candidates = obj["candidates"] as? [[String: Any]] ?? []
      let parts =
        (candidates.first?["content"] as? [String: Any])?["parts"] as? [[String: Any]] ?? []
      let text = parts.compactMap { $0["text"] as? String }.joined()
      if text.isEmpty { throw AIClientError.emptyResponse }
      return text
    case .openAICompatible:
      let choices = obj["choices"] as? [[String: Any]] ?? []
      let text = (choices.first?["message"] as? [String: Any])?["content"] as? String ?? ""
      if text.isEmpty { throw AIClientError.emptyResponse }
      return text
    }
  }

  /// Parses model text (tolerating ```json fences and leading prose) into a breakdown.
  public static func parseBreakdown(_ text: String, sentence: String) throws -> GrammarBreakdown {
    var t = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if let start = t.firstIndex(of: "{"), let end = t.lastIndex(of: "}") {
      t = String(t[start...end])
    }
    guard let data = t.data(using: .utf8) else { throw AIClientError.invalidJSON(text) }
    do {
      var b = try JSONDecoder().decode(GrammarBreakdown.self, from: data)
      b.sentence = sentence
      if b.translation.isEmpty && b.chunks.isEmpty { throw AIClientError.invalidJSON(text) }
      return b
    } catch let e as AIClientError {
      throw e
    } catch {
      throw AIClientError.invalidJSON(text)
    }
  }

  /// Cache key for a sentence under the current provider/model/language/prompt version.
  public func cacheKey(sentence: String) -> String {
    let material = [
      AIExplanationClient.promptVersion, settings.provider.rawValue, settings.model,
      settings.language,
      sentence,
    ].joined(separator: "\u{1}")
    return String(format: "%016llx", FNV1a.hash64(material))
  }

  /// Calls the API (no caching).
  public func explain(sentence: String, context: [String] = []) async throws -> GrammarBreakdown {
    let req = try makeRequest(sentence: sentence, context: context)
    let (data, response) = try await URLSession.shared.data(for: req)
    if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
      throw AIClientError.http(http.statusCode, String(decoding: data, as: UTF8.self))
    }
    return try AIExplanationClient.parseBreakdown(extractText(data), sentence: sentence)
  }
}

/// 64-bit FNV-1a hash (stable across launches, unlike `Hasher`).
public enum FNV1a {
  public static func hash64(_ s: String) -> UInt64 {
    var h: UInt64 = 0xcbf2_9ce4_8422_2325
    for b in s.utf8 {
      h ^= UInt64(b)
      h = h &* 0x0000_0100_0000_01B3
    }
    return h
  }
}

/// SQLite-backed cache of AI breakdowns.
public final class AIExplanationCache: @unchecked Sendable {
  private let db: SQLiteDatabase

  public init(db: SQLiteDatabase) throws {
    self.db = db
    try db.execute(
      "CREATE TABLE IF NOT EXISTS ai_cache(key TEXT PRIMARY KEY, sentence TEXT NOT NULL, json TEXT NOT NULL, created REAL NOT NULL)"
    )
  }

  public func get(_ key: String) -> GrammarBreakdown? {
    let json = try? db.query("SELECT json FROM ai_cache WHERE key = ?", [.text(key)]) {
      $0.string(0) ?? ""
    }.first
    guard let j = json, let data = j.data(using: .utf8) else { return nil }
    return try? JSONDecoder().decode(GrammarBreakdown.self, from: data)
  }

  public func put(_ key: String, _ b: GrammarBreakdown) throws {
    let data = try JSONEncoder().encode(b)
    try db.run(
      "INSERT OR REPLACE INTO ai_cache(key, sentence, json, created) VALUES(?,?,?,?)",
      [
        .text(key), .text(b.sentence), .text(String(decoding: data, as: UTF8.self)),
        .double(Date().timeIntervalSince1970),
      ])
  }

  public func count() -> Int {
    return (try? db.query("SELECT COUNT(*) FROM ai_cache") { Int($0.int(0)) }.first) ?? 0
  }

  public func clear() throws {
    try db.run("DELETE FROM ai_cache")
  }
}
