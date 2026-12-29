import Foundation

/// Anki export: tab-separated text import files and AnkiConnect requests.
public enum AnkiExport {
  /// Column order of the exported TSV.
  public static let columns = [
    "Expression", "Reading", "Furigana", "Meaning", "Sentence", "SentenceTranslation",
    "PitchAccent",
    "PitchPattern", "Audio", "Source", "Tags",
  ]

  /// Escapes a field for Anki's tab-separated importer (`#html:true`): tabs → space, newlines →
  /// `<br>`, and fields containing quotes are quoted with doubled quotes.
  public static func escapeField(_ s: String) -> String {
    var t = s.replacingOccurrences(of: "\t", with: " ")
    t = t.replacingOccurrences(of: "\r\n", with: "<br>").replacingOccurrences(
      of: "\n", with: "<br>"
    )
    .replacingOccurrences(of: "\r", with: "<br>")
    if t.contains("\"") {
      t = "\"" + t.replacingOccurrences(of: "\"", with: "\"\"") + "\""
    }
    return t
  }

  /// Pitch accent description for a card (e.g. `[2] 中高 LHLL`).
  public static func pitchText(reading: String, positions: [Int]) -> String {
    return positions.map { p in
      let pattern = PitchAccent.pattern(reading: reading, downstep: p)
      return "[\(p)] \(pattern.kind.rawValue) \(pattern.notation)"
    }.joined(separator: " / ")
  }

  /// One TSV row's fields (unescaped) for `card`.
  public static func fields(for card: Flashcard) -> [String] {
    let pitchSVG =
      card.pitch.first.map {
        PitchAccent.svg(PitchAccent.pattern(reading: card.reading, downstep: $0))
      } ?? ""
    return [
      card.expression,
      card.reading,
      Furigana.ankiBracket(card.ruby),
      card.meaning,
      highlight(card.sentence, word: card.expression),
      card.sentenceTranslation,
      pitchText(reading: card.reading, positions: card.pitch),
      pitchSVG,
      card.audioFile.map { "[sound:\($0)]" } ?? "",
      card.sourceTitle,
      card.tags.joined(separator: " "),
    ]
  }

  /// Bolds the target word inside the sentence.
  public static func highlight(_ sentence: String, word: String) -> String {
    guard !word.isEmpty, sentence.contains(word) else { return sentence }
    return sentence.replacingOccurrences(of: word, with: "<b>\(word)</b>")
  }

  /// Builds an Anki-importable `.tsv` (with `#separator`, `#html`, `#columns`, `#tags column`
  /// and optional `#deck` headers).
  public static func tsv(_ cards: [Flashcard], deck: String? = nil, notetype: String? = nil)
    -> String
  {
    var lines = ["#separator:tab", "#html:true"]
    if let deck = deck, !deck.isEmpty { lines.append("#deck:\(deck)") }
    if let notetype = notetype, !notetype.isEmpty { lines.append("#notetype:\(notetype)") }
    lines.append("#columns:" + columns.joined(separator: "\t"))
    lines.append("#tags column:\(columns.count)")
    for card in cards {
      lines.append(fields(for: card).map(escapeField).joined(separator: "\t"))
    }
    return lines.joined(separator: "\n") + "\n"
  }
}

/// AnkiConnect (https://foosoft.net/projects/anki-connect/) client configuration.
public struct AnkiConnectConfig: Codable, Hashable, Sendable {
  public var url: String = "http://127.0.0.1:8765"
  public var deck: String = "Kotori"
  public var noteType: String = "Basic"
  public var apiKey: String = ""
  /// Mapping of note-type field name → Kotori column (`Front` → `Expression`, …).
  public var fieldMap: [String: String] = ["Front": "Furigana", "Back": "Meaning"]

  public init() {}
}

/// Builds and sends AnkiConnect v6 requests over LAN / localhost.
public struct AnkiConnectClient: Sendable {
  public var config: AnkiConnectConfig

  public init(config: AnkiConnectConfig) {
    self.config = config
  }

  /// Resolves note fields from the configured field map.
  public func noteFields(for card: Flashcard) -> [String: String] {
    let values = Dictionary(
      uniqueKeysWithValues: zip(AnkiExport.columns, AnkiExport.fields(for: card)))
    var out: [String: String] = [:]
    for (field, column) in config.fieldMap {
      out[field] = values[column] ?? column
    }
    return out
  }

  /// JSON body for an action.
  public func requestBody(action: String, params: [String: Any] = [:]) throws -> Data {
    var body: [String: Any] = ["action": action, "version": 6]
    if !params.isEmpty { body["params"] = params }
    if !config.apiKey.isEmpty { body["key"] = config.apiKey }
    return try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
  }

  /// `addNote` body for `card` (duplicates rejected in the target deck).
  public func addNoteBody(_ card: Flashcard, audio: Data? = nil) throws -> Data {
    var fields = noteFields(for: card)
    var note: [String: Any] = [
      "deckName": config.deck, "modelName": config.noteType, "tags": card.tags,
      "options": ["allowDuplicate": false, "duplicateScope": "deck"],
    ]
    // Attach the mined sentence clip; AnkiConnect stores it in collection.media and appends
    // `[sound:…]` to the target field (the note field mapped to the Audio column, else the last).
    if let audio = audio, !audio.isEmpty, let name = card.audioFile {
      let target =
        config.fieldMap.first(where: { $0.value == "Audio" })?.key ?? config.fieldMap.keys.sorted()
        .last ?? "Back"
      if config.fieldMap[target] == "Audio" { fields[target] = "" }
      note["audio"] = [["data": audio.base64EncodedString(), "filename": name, "fields": [target]]]
    }
    note["fields"] = fields
    return try requestBody(action: "addNote", params: ["note": note])
  }

  /// Sends a request and returns the `result` field, throwing on AnkiConnect `error`.
  public func send(_ body: Data) async throws -> Any? {
    guard let url = URL(string: config.url) else { throw AnkiConnectError.invalidURL(config.url) }
    var req = URLRequest(url: url, timeoutInterval: 10)
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = body
    let (data, _) = try await URLSession.shared.data(for: req)
    return try AnkiConnectClient.parseResponse(data)
  }

  public static func parseResponse(_ data: Data) throws -> Any? {
    guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw AnkiConnectError.badResponse
    }
    if let err = obj["error"] as? String, !err.isEmpty { throw AnkiConnectError.server(err) }
    return obj["result"].flatMap { $0 is NSNull ? nil : $0 }
  }

  /// Ensures the deck exists, then pushes all cards; returns the created note ids.
  public func push(_ cards: [Flashcard], audio: @Sendable (Flashcard) -> Data? = { _ in nil })
    async throws
    -> [Int64]
  {
    _ = try await send(requestBody(action: "createDeck", params: ["deck": config.deck]))
    var ids: [Int64] = []
    for card in cards {
      if let id = try await send(addNoteBody(card, audio: audio(card))) as? NSNumber {
        ids.append(id.int64Value)
      }
    }
    return ids
  }

  /// Connectivity check (`version` action).
  public func version() async throws -> Int {
    return (try await send(requestBody(action: "version")) as? NSNumber)?.intValue ?? 0
  }
}

public enum AnkiConnectError: Error, Equatable, CustomStringConvertible {
  case invalidURL(String)
  case badResponse
  case server(String)

  public var description: String {
    switch self {
    case .invalidURL(let u): return "Invalid AnkiConnect URL: \(u)"
    case .badResponse: return "Unexpected AnkiConnect response"
    case .server(let e): return "AnkiConnect: \(e)"
    }
  }
}
