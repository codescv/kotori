import Foundation

/// SQLite-backed flashcard deck with review queue and history.
public final class CardStore: @unchecked Sendable {
  public let db: SQLiteDatabase

  public init(db: SQLiteDatabase) throws {
    self.db = db
    try db.execute(
      """
      CREATE TABLE IF NOT EXISTS cards(
        id INTEGER PRIMARY KEY, expression TEXT NOT NULL, reading TEXT NOT NULL, json TEXT NOT NULL,
        due REAL NOT NULL, state TEXT NOT NULL, created REAL NOT NULL);
      CREATE INDEX IF NOT EXISTS cards_due ON cards(due);
      CREATE UNIQUE INDEX IF NOT EXISTS cards_unique ON cards(expression, reading);
      CREATE TABLE IF NOT EXISTS reviews(
        id INTEGER PRIMARY KEY, card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        rating INTEGER NOT NULL, reviewed REAL NOT NULL, interval_days REAL NOT NULL);
      """)
  }

  private func encode(_ card: Flashcard) throws -> String {
    let enc = JSONEncoder()
    enc.dateEncodingStrategy = .secondsSince1970
    return String(decoding: try enc.encode(card), as: UTF8.self)
  }

  private func decode(_ id: Int64, _ json: String) -> Flashcard? {
    let dec = JSONDecoder()
    dec.dateDecodingStrategy = .secondsSince1970
    guard var c = try? dec.decode(Flashcard.self, from: Data(json.utf8)) else { return nil }
    c.id = id
    return c
  }

  /// Adds a card; if one with the same expression+reading exists, updates its sentence/meaning
  /// and returns the existing id (so re-mining never duplicates).
  @discardableResult
  public func add(_ card: Flashcard) throws -> Int64 {
    if let existing = try find(expression: card.expression, reading: card.reading) {
      var merged = existing
      if !card.sentence.isEmpty { merged.sentence = card.sentence }
      if !card.sentenceTranslation.isEmpty { merged.sentenceTranslation = card.sentenceTranslation }
      if !card.meaning.isEmpty { merged.meaning = card.meaning }
      if card.audioFile != nil { merged.audioFile = card.audioFile }
      if card.mediaStartMs != nil {
        merged.mediaStartMs = card.mediaStartMs
        merged.mediaEndMs = card.mediaEndMs
      }
      try update(merged)
      return existing.id
    }
    try db.run(
      "INSERT INTO cards(expression, reading, json, due, state, created) VALUES(?,?,?,?,?,?)",
      [
        .text(card.expression), .text(card.reading), .text(try encode(card)),
        .double(card.scheduling.due.timeIntervalSince1970), .text(card.scheduling.state.rawValue),
        .double(card.createdAt.timeIntervalSince1970),
      ])
    return db.lastInsertRowID
  }

  public func update(_ card: Flashcard) throws {
    try db.run(
      "UPDATE cards SET json = ?, due = ?, state = ?, expression = ?, reading = ? WHERE id = ?",
      [
        .text(try encode(card)), .double(card.scheduling.due.timeIntervalSince1970),
        .text(card.scheduling.state.rawValue), .text(card.expression), .text(card.reading),
        .int(card.id),
      ])
  }

  public func delete(id: Int64) throws {
    try db.run("DELETE FROM cards WHERE id = ?", [.int(id)])
  }

  public func find(expression: String, reading: String) throws -> Flashcard? {
    return try db.query(
      "SELECT id, json FROM cards WHERE expression = ? AND reading = ?",
      [.text(expression), .text(reading)]
    ) { r in self.decode(r.int(0), r.string(1) ?? "") }.compactMap { $0 }.first
  }

  public func all() throws -> [Flashcard] {
    return try db.query("SELECT id, json FROM cards ORDER BY created DESC") { r in
      self.decode(r.int(0), r.string(1) ?? "")
    }.compactMap { $0 }
  }

  /// Cards due at `now`, learning/relearning first, then reviews, then new (capped by `newLimit`).
  public func dueQueue(now: Date = Date(), newLimit: Int = 20) throws -> [Flashcard] {
    let due = try db.query(
      "SELECT id, json FROM cards WHERE due <= ? AND state != 'new' ORDER BY due",
      [.double(now.timeIntervalSince1970)]
    ) { r in self.decode(r.int(0), r.string(1) ?? "") }.compactMap { $0 }
    let newCards = try db.query(
      "SELECT id, json FROM cards WHERE state = 'new' ORDER BY created LIMIT ?",
      [.int(Int64(newLimit))]
    ) { r in self.decode(r.int(0), r.string(1) ?? "") }.compactMap { $0 }
    let learning = due.filter {
      $0.scheduling.state == .learning || $0.scheduling.state == .relearning
    }
    let reviews = due.filter { $0.scheduling.state == .review }
    return learning + reviews + newCards
  }

  /// Applies a review and records history.
  @discardableResult
  public func review(
    _ card: Flashcard, rating: ReviewRating, scheduler: Scheduler, now: Date = Date()
  ) throws
    -> Flashcard
  {
    var next = card
    next.scheduling = scheduler.review(card.scheduling, rating: rating, now: now)
    try db.transaction {
      try update(next)
      try db.run(
        "INSERT INTO reviews(card_id, rating, reviewed, interval_days) VALUES(?,?,?,?)",
        [
          .int(card.id), .int(Int64(rating.rawValue)), .double(now.timeIntervalSince1970),
          .double(next.scheduling.intervalDays),
        ])
    }
    return next
  }

  public struct Stats: Hashable, Sendable {
    public let total: Int
    public let new: Int
    public let due: Int
    public let reviewedToday: Int

    public init(total: Int, new: Int, due: Int, reviewedToday: Int) {
      self.total = total
      self.new = new
      self.due = due
      self.reviewedToday = reviewedToday
    }
  }

  public func stats(now: Date = Date()) throws -> Stats {
    let total = try db.query("SELECT COUNT(*) FROM cards") { Int($0.int(0)) }.first ?? 0
    let new =
      try db.query("SELECT COUNT(*) FROM cards WHERE state = 'new'") { Int($0.int(0)) }.first ?? 0
    let due =
      try db.query(
        "SELECT COUNT(*) FROM cards WHERE state != 'new' AND due <= ?",
        [.double(now.timeIntervalSince1970)]
      ) { Int($0.int(0)) }.first ?? 0
    let startOfDay = Calendar.current.startOfDay(for: now).timeIntervalSince1970
    let today =
      try db.query("SELECT COUNT(*) FROM reviews WHERE reviewed >= ?", [.double(startOfDay)]) {
        Int($0.int(0))
      }.first ?? 0
    return Stats(total: total, new: new, due: due, reviewedToday: today)
  }
}
