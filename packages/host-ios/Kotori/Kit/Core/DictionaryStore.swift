import Foundation

/// SQLite-backed multi-dictionary store with Yomitan-style deinflected longest-match lookup.
public final class DictionaryStore: @unchecked Sendable {
  public let db: SQLiteDatabase
  public let deinflector: Deinflector

  /// Opens the store at `path` (`":memory:"` for tests) and creates the schema.
  public init(path: String, deinflector: Deinflector = .shared) throws {
    db = try SQLiteDatabase(path: path)
    self.deinflector = deinflector
    try createSchema()
  }

  private func createSchema() throws {
    try db.execute(
      """
      CREATE TABLE IF NOT EXISTS dictionaries(
        id INTEGER PRIMARY KEY, title TEXT NOT NULL UNIQUE, revision TEXT NOT NULL DEFAULT '',
        imported_at REAL NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS terms(
        id INTEGER PRIMARY KEY, dict_id INTEGER NOT NULL REFERENCES dictionaries(id) ON DELETE CASCADE,
        expression TEXT NOT NULL, reading TEXT NOT NULL, pos TEXT NOT NULL DEFAULT '',
        glosses TEXT NOT NULL, score INTEGER NOT NULL DEFAULT 0, sequence INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS terms_expression ON terms(expression);
      CREATE INDEX IF NOT EXISTS terms_reading ON terms(reading);
      CREATE TABLE IF NOT EXISTS pitch(
        dict_id INTEGER NOT NULL REFERENCES dictionaries(id) ON DELETE CASCADE,
        expression TEXT NOT NULL, reading TEXT NOT NULL, positions TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS pitch_expression ON pitch(expression);
      CREATE TABLE IF NOT EXISTS freq(
        dict_id INTEGER NOT NULL REFERENCES dictionaries(id) ON DELETE CASCADE,
        expression TEXT NOT NULL, reading TEXT NOT NULL DEFAULT '', value INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS freq_expression ON freq(expression);
      CREATE TABLE IF NOT EXISTS kanji(
        dict_id INTEGER NOT NULL REFERENCES dictionaries(id) ON DELETE CASCADE,
        character TEXT NOT NULL, onyomi TEXT NOT NULL, kunyomi TEXT NOT NULL,
        meanings TEXT NOT NULL, stroke_count INTEGER);
      CREATE INDEX IF NOT EXISTS kanji_character ON kanji(character);
      """)
  }

  // MARK: - Dictionaries

  /// Creates (or replaces) a dictionary row and returns its id.
  @discardableResult
  public func createDictionary(title: String, revision: String) throws -> Int64 {
    try db.run("DELETE FROM dictionaries WHERE title = ?", [.text(title)])
    try db.run(
      "INSERT INTO dictionaries(title, revision, imported_at) VALUES(?, ?, ?)",
      [.text(title), .text(revision), .double(Date().timeIntervalSince1970)])
    return db.lastInsertRowID
  }

  public func deleteDictionary(id: Int64) throws {
    try db.run("DELETE FROM dictionaries WHERE id = ?", [.int(id)])
  }

  public func dictionaries() throws -> [DictionaryInfo] {
    return try db.query(
      """
      SELECT d.id, d.title, d.revision,
        (SELECT COUNT(*) FROM terms t WHERE t.dict_id = d.id),
        (SELECT COUNT(*) FROM kanji k WHERE k.dict_id = d.id),
        (SELECT COUNT(*) FROM pitch p WHERE p.dict_id = d.id) +
        (SELECT COUNT(*) FROM freq f WHERE f.dict_id = d.id)
      FROM dictionaries d ORDER BY d.id
      """
    ) { r in
      DictionaryInfo(
        id: r.int(0), title: r.string(1) ?? "", revision: r.string(2) ?? "",
        termCount: Int(r.int(3)), kanjiCount: Int(r.int(4)), metaCount: Int(r.int(5)))
    }
  }

  public func hasDictionary(title: String) throws -> Bool {
    return try !db.query("SELECT 1 FROM dictionaries WHERE title = ?", [.text(title)]) { _ in 1 }
      .isEmpty
  }

  // MARK: - Bulk insert

  /// Batched writer used by importers (call inside `db.transaction`).
  public final class Writer {
    let dictID: Int64
    let terms: SQLiteStatement
    let pitch: SQLiteStatement
    let freq: SQLiteStatement
    let kanji: SQLiteStatement
    public private(set) var termCount = 0
    public private(set) var kanjiCount = 0
    public private(set) var metaCount = 0

    init(
      dictID: Int64, terms: SQLiteStatement, pitch: SQLiteStatement, freq: SQLiteStatement,
      kanji: SQLiteStatement
    ) {
      self.dictID = dictID
      self.terms = terms
      self.pitch = pitch
      self.freq = freq
      self.kanji = kanji
    }

    public func addTerm(
      expression: String, reading: String, pos: String, glosses: [String], score: Int = 0,
      sequence: Int = 0
    ) throws {
      let readingNorm = reading.isEmpty ? expression : Kana.toHiragana(reading)
      let json = String(data: try JSONSerialization.data(withJSONObject: glosses), encoding: .utf8)
      try terms.run([
        .int(dictID), .text(expression), .text(readingNorm), .text(pos), .of(json),
        .int(Int64(score)), .int(Int64(sequence)),
      ])
      termCount += 1
    }

    public func addPitch(expression: String, reading: String, positions: [Int]) throws {
      guard !positions.isEmpty else { return }
      try pitch.run([
        .int(dictID), .text(expression), .text(Kana.toHiragana(reading)),
        .text(positions.map(String.init).joined(separator: ",")),
      ])
      metaCount += 1
    }

    public func addFrequency(expression: String, reading: String, value: Int) throws {
      try freq.run([
        .int(dictID), .text(expression), .text(Kana.toHiragana(reading)), .int(Int64(value)),
      ])
      metaCount += 1
    }

    public func addKanji(_ k: KanjiEntry) throws {
      let meanings = String(
        data: try JSONSerialization.data(withJSONObject: k.meanings), encoding: .utf8)
      try kanji.run([
        .int(dictID), .text(k.character), .text(k.onyomi.joined(separator: " ")),
        .text(k.kunyomi.joined(separator: " ")), .of(meanings), .of(k.strokeCount),
      ])
      kanjiCount += 1
    }
  }

  /// Opens a dictionary and runs `body` with a batched writer inside one transaction.
  @discardableResult
  public func importDictionary(title: String, revision: String, _ body: (Writer) throws -> Void)
    throws -> DictionaryInfo
  {
    try db.transaction {
      let id = try createDictionary(title: title, revision: revision)
      try db.withStatement(
        "INSERT INTO terms(dict_id, expression, reading, pos, glosses, score, sequence) VALUES(?,?,?,?,?,?,?)"
      ) { terms in
        try db.withStatement(
          "INSERT INTO pitch(dict_id, expression, reading, positions) VALUES(?,?,?,?)"
        ) { pitch in
          try db.withStatement(
            "INSERT INTO freq(dict_id, expression, reading, value) VALUES(?,?,?,?)"
          ) {
            freq in
            try db.withStatement(
              "INSERT INTO kanji(dict_id, character, onyomi, kunyomi, meanings, stroke_count) VALUES(?,?,?,?,?,?)"
            ) { kanji in
              let w = Writer(dictID: id, terms: terms, pitch: pitch, freq: freq, kanji: kanji)
              try body(w)
            }
          }
        }
      }
    }
    return try dictionaries().first(where: { $0.title == title })
      ?? DictionaryInfo(
        id: 0, title: title, revision: revision, termCount: 0, kanjiCount: 0, metaCount: 0)
  }

  // MARK: - Queries

  private static let termColumns =
    "t.id, t.expression, t.reading, t.pos, t.glosses, t.score, d.title"

  private func mapTerm(_ r: SQLiteRow) -> DictionaryEntry {
    let glossJSON = r.string(4) ?? "[]"
    let glosses =
      (try? JSONSerialization.jsonObject(with: Data(glossJSON.utf8))) as? [String] ?? [glossJSON]
    return DictionaryEntry(
      id: r.int(0), expression: r.string(1) ?? "", reading: r.string(2) ?? "",
      partsOfSpeech: r.string(3) ?? "", glosses: glosses, score: Int(r.int(5)),
      dictionary: r.string(6) ?? "")
  }

  /// Exact headword (expression or kana reading) lookup.
  public func entries(for term: String) throws -> [DictionaryEntry] {
    let hira = Kana.toHiragana(term)
    return try db.query(
      """
      SELECT \(DictionaryStore.termColumns) FROM terms t JOIN dictionaries d ON d.id = t.dict_id
      WHERE t.expression = ? OR t.reading = ? ORDER BY t.score DESC, t.id
      """, [.text(term), .text(hira)], map: mapTerm)
  }

  /// Prefix search over expressions and readings (for the dictionary search screen).
  public func search(_ query: String, limit: Int = 50) throws -> [DictionaryEntry] {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return [] }
    var results: [DictionaryEntry] = []
    var seen: Set<Int64> = []
    // Deinflected exact matches first (so 食べた finds 食べる).
    for d in deinflector.deinflect(q) {
      for e in try entries(for: d.term)
      where !seen.contains(e.id)
        && Deinflector.classesMatch(d.wordClasses, posTags: e.partsOfSpeech)
      {
        seen.insert(e.id)
        results.append(e)
      }
    }
    let hira = Kana.toHiragana(q)
    let like = q.replacingOccurrences(of: "%", with: "") + "%"
    let likeHira = hira.replacingOccurrences(of: "%", with: "") + "%"
    let more = try db.query(
      """
      SELECT \(DictionaryStore.termColumns) FROM terms t JOIN dictionaries d ON d.id = t.dict_id
      WHERE t.expression LIKE ? OR t.reading LIKE ? OR t.glosses LIKE ?
      ORDER BY length(t.expression), t.score DESC LIMIT ?
      """, [.text(like), .text(likeHira), .text("%\(q)%"), .int(Int64(limit))], map: mapTerm)
    for e in more where !seen.contains(e.id) {
      seen.insert(e.id)
      results.append(e)
    }
    return Array(results.prefix(limit))
  }

  public func pitchPositions(expression: String, reading: String) throws -> [Int] {
    let rows = try db.query(
      "SELECT reading, positions FROM pitch WHERE expression = ?", [.text(expression)]
    ) { r in (r.string(0) ?? "", r.string(1) ?? "") }
    let hira = Kana.toHiragana(reading)
    var out: [Int] = []
    for (rd, pos) in rows where rd == hira || rd.isEmpty {
      for p in pos.split(separator: ",").compactMap({ Int($0) }) where !out.contains(p) {
        out.append(p)
      }
    }
    return out
  }

  public func frequency(expression: String, reading: String) throws -> Int? {
    return try db.query(
      "SELECT value FROM freq WHERE expression = ? AND (reading = ? OR reading = '') ORDER BY value LIMIT 1",
      [.text(expression), .text(Kana.toHiragana(reading))]
    ) { Int($0.int(0)) }.first
  }

  public func kanji(_ character: String) throws -> KanjiEntry? {
    return try db.query(
      "SELECT character, onyomi, kunyomi, meanings, stroke_count FROM kanji WHERE character = ? LIMIT 1",
      [.text(character)]
    ) { r in
      let meanings =
        (try? JSONSerialization.jsonObject(with: Data((r.string(3) ?? "[]").utf8))) as? [String]
        ?? []
      return KanjiEntry(
        character: r.string(0) ?? "",
        onyomi: (r.string(1) ?? "").split(separator: " ").map(String.init),
        kunyomi: (r.string(2) ?? "").split(separator: " ").map(String.init), meanings: meanings,
        strokeCount: r.isNull(4) ? nil : Int(r.int(4)))
    }.first
  }

  /// Kanji breakdown for every distinct kanji in `text`.
  public func kanjiBreakdown(_ text: String) throws -> [KanjiEntry] {
    var seen: Set<Character> = []
    var out: [KanjiEntry] = []
    for ch in text where Kana.isKanji(ch) && !seen.contains(ch) {
      seen.insert(ch)
      if let k = try kanji(String(ch)) { out.append(k) }
    }
    return out
  }

  /// Yomitan-style scan: deinflects every prefix of `text` (longest first), looks each candidate up,
  /// filters by part of speech and ranks by match length, derivation length, frequency and score.
  public func lookup(_ text: String, maxLength: Int = 16, limit: Int = 24) throws -> [LookupResult]
  {
    let trimmed = String(text.drop(while: { $0.isWhitespace }))
    guard !trimmed.isEmpty else { return [] }
    var results: [LookupResult] = []
    var seen: Set<Int64> = []
    for cand in deinflector.scanPrefixes(trimmed, maxLength: maxLength) {
      for e in try entries(for: cand.term) where !seen.contains(e.id) {
        guard Deinflector.classesMatch(cand.wordClasses, posTags: e.partsOfSpeech) else { continue }
        seen.insert(e.id)
        results.append(
          LookupResult(
            surface: cand.surface, matchedLength: cand.matchedLength, entry: e,
            reasons: cand.reasons,
            pitches: try pitchPositions(expression: e.expression, reading: e.reading),
            frequency: try frequency(expression: e.expression, reading: e.reading),
            kanji: try kanjiBreakdown(e.expression)))
      }
    }
    results.sort { a, b in
      if a.matchedLength != b.matchedLength { return a.matchedLength > b.matchedLength }
      let aExact = a.entry.expression == a.surface || a.entry.reading == Kana.toHiragana(a.surface)
      let bExact = b.entry.expression == b.surface || b.entry.reading == Kana.toHiragana(b.surface)
      if aExact != bExact { return aExact }
      let aExpr = a.entry.expression == a.surface || trimmed.hasPrefix(a.entry.expression)
      let bExpr = b.entry.expression == b.surface || trimmed.hasPrefix(b.entry.expression)
      if aExpr != bExpr { return aExpr }
      if a.reasons.count != b.reasons.count { return a.reasons.count < b.reasons.count }
      let af = a.frequency ?? Int.max
      let bf = b.frequency ?? Int.max
      if af != bf { return af < bf }
      return a.entry.score > b.entry.score
    }
    return Array(results.prefix(limit))
  }

  /// Length (in Characters) of the longest dictionary match at the start of `text`, or 0.
  public func longestMatch(_ text: String, maxLength: Int = 12) -> (
    length: Int, entry: DictionaryEntry
  )? {
    for cand in deinflector.scanPrefixes(text, maxLength: maxLength) {
      guard let entries = try? entries(for: cand.term) else { continue }
      if let e = entries.first(where: {
        Deinflector.classesMatch(cand.wordClasses, posTags: $0.partsOfSpeech)
      }) {
        return (cand.matchedLength, e)
      }
    }
    return nil
  }

  // MARK: - Starter dictionary

  /// Installs the bundled starter dictionary if it isn't present yet.
  public func installStarterDictionaryIfNeeded() throws {
    if try hasDictionary(title: StarterDictionary.title) { return }
    try StarterDictionary.install(into: self)
  }
}
