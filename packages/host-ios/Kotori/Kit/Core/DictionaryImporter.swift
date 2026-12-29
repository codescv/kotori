import Foundation

/// Errors raised by dictionary importers.
public enum DictionaryImportError: Error, Equatable, CustomStringConvertible {
  case unrecognizedFormat(String)
  case missingIndex
  case invalidJSON(String)

  public var description: String {
    switch self {
    case .unrecognizedFormat(let s): return "Unrecognized dictionary format: \(s)"
    case .missingIndex: return "Yomitan archive has no index.json"
    case .invalidJSON(let s): return "Invalid dictionary JSON: \(s)"
    }
  }
}

/// Imports offline dictionaries: Yomitan `.zip` archives (term/meta/kanji banks), loose Yomitan
/// bank `.json` files, jmdict-simplified `.json`, and Kotori-schema `.sqlite` databases.
public struct DictionaryImporter {
  public let store: DictionaryStore

  public init(store: DictionaryStore) {
    self.store = store
  }

  /// Imports the file at `url`, dispatching on its extension / content.
  @discardableResult
  public func importFile(at url: URL) throws -> DictionaryInfo {
    let ext = url.pathExtension.lowercased()
    switch ext {
    case "zip":
      return try importYomitanZip(
        ZipArchive(url: url), fallbackTitle: url.deletingPathExtension().lastPathComponent)
    case "sqlite", "db", "sqlite3":
      return try importSQLite(at: url)
    case "json":
      return try importJSON(
        Data(contentsOf: url), title: url.deletingPathExtension().lastPathComponent)
    default:
      throw DictionaryImportError.unrecognizedFormat(ext)
    }
  }

  // MARK: - Yomitan

  /// Imports a Yomitan dictionary archive.
  @discardableResult
  public func importYomitanZip(_ zip: ZipArchive, fallbackTitle: String = "Imported") throws
    -> DictionaryInfo
  {
    guard let indexEntry = zip.entries.first(where: { $0.fileName == "index.json" }) else {
      throw DictionaryImportError.missingIndex
    }
    let index =
      try JSONSerialization.jsonObject(with: zip.read(indexEntry)) as? [String: Any] ?? [:]
    let title = (index["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? fallbackTitle
    let revision = (index["revision"] as? String) ?? "\(index["revision"] ?? "")"
    let banks = zip.entries.filter { !$0.isDirectory && $0.fileName.hasSuffix(".json") }
      .sorted { $0.path.localizedStandardCompare($1.path) == .orderedAscending }
    return try store.importDictionary(title: title, revision: revision) { w in
      for bank in banks {
        let name = bank.fileName
        guard name != "index.json" else { continue }
        if name.hasPrefix("term_bank_") {
          try YomitanParser.importTermBank(try zip.read(bank), into: w)
        } else if name.hasPrefix("term_meta_bank_") {
          try YomitanParser.importTermMetaBank(try zip.read(bank), into: w)
        } else if name.hasPrefix("kanji_bank_") {
          try YomitanParser.importKanjiBank(try zip.read(bank), into: w)
        }
      }
    }
  }

  // MARK: - JSON

  /// Imports a loose JSON file: Yomitan term/meta/kanji bank array or jmdict-simplified object.
  @discardableResult
  public func importJSON(_ data: Data, title: String) throws -> DictionaryInfo {
    let root: Any
    do {
      root = try JSONSerialization.jsonObject(with: data)
    } catch {
      throw DictionaryImportError.invalidJSON(error.localizedDescription)
    }
    if let obj = root as? [String: Any], let words = obj["words"] as? [[String: Any]] {
      let dictTitle = (obj["dictDate"] as? String).map { "JMdict \($0)" } ?? title
      return try store.importDictionary(title: dictTitle, revision: obj["version"] as? String ?? "")
      {
        w in
        try JMdictSimplifiedParser.importWords(words, into: w)
      }
    }
    if let rows = root as? [Any] {
      return try store.importDictionary(title: title, revision: "") { w in
        try YomitanParser.importRows(rows, into: w)
      }
    }
    throw DictionaryImportError.unrecognizedFormat("json")
  }

  // MARK: - SQLite

  /// Imports a Kotori-schema SQLite dictionary (e.g. exported from another device).
  @discardableResult
  public func importSQLite(at url: URL) throws -> DictionaryInfo {
    let other = try DictionaryStore(path: url.path)
    let infos = try other.dictionaries()
    guard !infos.isEmpty else {
      throw DictionaryImportError.unrecognizedFormat("sqlite without dictionaries")
    }
    var last: DictionaryInfo?
    for info in infos {
      let terms = try other.db.query(
        "SELECT expression, reading, pos, glosses, score, sequence FROM terms WHERE dict_id = ?",
        [.int(info.id)]
      ) { r -> (String, String, String, [String], Int, Int) in
        let g =
          (try? JSONSerialization.jsonObject(with: Data((r.string(3) ?? "[]").utf8))) as? [String]
          ?? []
        return (
          r.string(0) ?? "", r.string(1) ?? "", r.string(2) ?? "", g, Int(r.int(4)), Int(r.int(5))
        )
      }
      let pitches = try other.db.query(
        "SELECT expression, reading, positions FROM pitch WHERE dict_id = ?", [.int(info.id)]
      ) { r in
        (
          r.string(0) ?? "", r.string(1) ?? "",
          (r.string(2) ?? "").split(separator: ",").compactMap { Int($0) }
        )
      }
      let freqs = try other.db.query(
        "SELECT expression, reading, value FROM freq WHERE dict_id = ?", [.int(info.id)]
      ) { r in (r.string(0) ?? "", r.string(1) ?? "", Int(r.int(2))) }
      let kanjiChars = try other.db.query(
        "SELECT DISTINCT character FROM kanji WHERE dict_id = ?", [.int(info.id)]
      ) {
        $0.string(0) ?? ""
      }
      last = try store.importDictionary(title: info.title, revision: info.revision) { w in
        for t in terms {
          try w.addTerm(
            expression: t.0, reading: t.1, pos: t.2, glosses: t.3, score: t.4, sequence: t.5)
        }
        for p in pitches { try w.addPitch(expression: p.0, reading: p.1, positions: p.2) }
        for f in freqs { try w.addFrequency(expression: f.0, reading: f.1, value: f.2) }
        for c in kanjiChars { if let k = try other.kanji(c) { try w.addKanji(k) } }
      }
    }
    return last!
  }
}

/// Parsers for Yomitan dictionary bank rows.
public enum YomitanParser {
  /// Dispatches a loose bank by row shape.
  static func importRows(_ rows: [Any], into w: DictionaryStore.Writer) throws {
    for row in rows {
      guard let r = row as? [Any], r.count >= 3 else { continue }
      if r.count >= 6, r[5] is [Any] {
        try importTermRow(r, into: w)
      } else if let mode = r[1] as? String, mode == "pitch" || mode == "freq" {
        try importMetaRow(r, into: w)
      } else if r.count >= 5, r[4] is [Any] {
        try importKanjiRow(r, into: w)
      }
    }
  }

  public static func importTermBank(_ data: Data, into w: DictionaryStore.Writer) throws {
    guard let rows = try JSONSerialization.jsonObject(with: data) as? [Any] else { return }
    for row in rows { if let r = row as? [Any] { try importTermRow(r, into: w) } }
  }

  public static func importTermMetaBank(_ data: Data, into w: DictionaryStore.Writer) throws {
    guard let rows = try JSONSerialization.jsonObject(with: data) as? [Any] else { return }
    for row in rows { if let r = row as? [Any] { try importMetaRow(r, into: w) } }
  }

  public static func importKanjiBank(_ data: Data, into w: DictionaryStore.Writer) throws {
    guard let rows = try JSONSerialization.jsonObject(with: data) as? [Any] else { return }
    for row in rows { if let r = row as? [Any] { try importKanjiRow(r, into: w) } }
  }

  /// `[expression, reading, definitionTags, rules, score, glossary[], sequence, termTags]`.
  static func importTermRow(_ r: [Any], into w: DictionaryStore.Writer) throws {
    guard r.count >= 6, let expression = r[0] as? String, !expression.isEmpty else { return }
    let reading = (r[1] as? String) ?? ""
    let defTags = (r[2] as? String) ?? ""
    let rules = (r[3] as? String) ?? ""
    let score = (r[4] as? NSNumber)?.intValue ?? 0
    let glossary = (r[5] as? [Any]) ?? []
    let sequence = r.count > 6 ? ((r[6] as? NSNumber)?.intValue ?? 0) : 0
    let glosses = glossary.compactMap(flattenGloss).filter { !$0.isEmpty }
    guard !glosses.isEmpty else { return }
    let pos = [rules, defTags].filter { !$0.isEmpty }.joined(separator: " ")
    try w.addTerm(
      expression: expression, reading: reading, pos: pos, glosses: glosses, score: score,
      sequence: sequence)
  }

  /// `[expression, "pitch"|"freq", data]`.
  static func importMetaRow(_ r: [Any], into w: DictionaryStore.Writer) throws {
    guard r.count >= 3, let expression = r[0] as? String, let mode = r[1] as? String else { return }
    if mode == "pitch", let data = r[2] as? [String: Any] {
      let reading = (data["reading"] as? String) ?? expression
      var positions: [Int] = []
      for p in (data["pitches"] as? [Any]) ?? [] {
        guard let po = p as? [String: Any] else { continue }
        if let n = po["position"] as? NSNumber {
          positions.append(n.intValue)
        } else if let s = po["position"] as? String {
          if let n = Int(s) {
            positions.append(n)
          } else if let n = PitchAccent.position(fromPattern: s) {
            positions.append(n)
          }
        } else if let pattern = po["pattern"] as? String,
          let n = PitchAccent.position(fromPattern: pattern)
        {
          positions.append(n)
        }
      }
      try w.addPitch(expression: expression, reading: reading, positions: positions)
    } else if mode == "freq" {
      var reading = ""
      var value: Int?
      func parseValue(_ v: Any?) -> Int? {
        if let n = v as? NSNumber { return n.intValue }
        if let s = v as? String { return Int(s.prefix(while: { $0.isNumber })) }
        if let o = v as? [String: Any] {
          return parseValue(o["value"]) ?? parseValue(o["displayValue"])
        }
        return nil
      }
      if let o = r[2] as? [String: Any], o["frequency"] != nil {
        reading = (o["reading"] as? String) ?? ""
        value = parseValue(o["frequency"])
      } else {
        value = parseValue(r[2])
      }
      if let v = value { try w.addFrequency(expression: expression, reading: reading, value: v) }
    }
  }

  /// `[character, onyomi, kunyomi, tags, meanings[], stats{}]`.
  static func importKanjiRow(_ r: [Any], into w: DictionaryStore.Writer) throws {
    guard r.count >= 5, let ch = r[0] as? String else { return }
    let on = ((r[1] as? String) ?? "").split(separator: " ").map(String.init)
    let kun = ((r[2] as? String) ?? "").split(separator: " ").map(String.init)
    let meanings = ((r[4] as? [Any]) ?? []).compactMap { $0 as? String }
    var strokes: Int?
    if r.count > 5, let stats = r[5] as? [String: Any] {
      strokes =
        (stats["strokes"] as? String).flatMap(Int.init) ?? (stats["strokes"] as? NSNumber)?.intValue
    }
    try w.addKanji(
      KanjiEntry(character: ch, onyomi: on, kunyomi: kun, meanings: meanings, strokeCount: strokes))
  }

  /// Flattens a Yomitan glossary item (string, `text`, or `structured-content`) to plain text.
  public static func flattenGloss(_ item: Any) -> String? {
    if let s = item as? String { return s.trimmingCharacters(in: .whitespacesAndNewlines) }
    if let o = item as? [String: Any] {
      switch o["type"] as? String {
      case "text": return (o["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
      case "structured-content":
        return collapse(flattenStructured(o["content"] as Any))
      case "image": return nil
      default: return nil
      }
    }
    return nil  // Deinflection arrays and unknown shapes are ignored.
  }

  private static let blockTags: Set<String> = [
    "div", "li", "ol", "ul", "br", "tr", "p", "summary", "details",
  ]

  static func flattenStructured(_ node: Any) -> String {
    if let s = node as? String { return s }
    if let arr = node as? [Any] { return arr.map(flattenStructured).joined() }
    if let o = node as? [String: Any] {
      let tag = (o["tag"] as? String) ?? ""
      if tag == "rt" || tag == "rp" || tag == "img" { return "" }
      if let data = o["data"] as? [String: Any], let content = data["content"] as? String,
        content == "attribution" || content == "backlink"
      {
        return ""
      }
      let inner = o["content"].map(flattenStructured) ?? ""
      if tag == "br" { return "\n" }
      return blockTags.contains(tag) ? "\n" + inner + "\n" : inner
    }
    return ""
  }

  private static func collapse(_ s: String) -> String {
    return s.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
      .filter { !$0.isEmpty }.joined(separator: "; ")
  }
}

/// Parser for the jmdict-simplified JSON format (`{"words":[{kanji, kana, sense}]}`).
public enum JMdictSimplifiedParser {
  static func importWords(_ words: [[String: Any]], into w: DictionaryStore.Writer) throws {
    for (i, word) in words.enumerated() {
      let kanji = ((word["kanji"] as? [[String: Any]]) ?? []).compactMap { $0["text"] as? String }
      let kana = ((word["kana"] as? [[String: Any]]) ?? []).compactMap { $0["text"] as? String }
      guard let firstKana = kana.first else { continue }
      var pos: [String] = []
      var glosses: [String] = []
      for sense in (word["sense"] as? [[String: Any]]) ?? [] {
        for p in (sense["partOfSpeech"] as? [String]) ?? [] where !pos.contains(p) { pos.append(p) }
        let g = ((sense["gloss"] as? [[String: Any]]) ?? []).compactMap { $0["text"] as? String }
        if !g.isEmpty { glosses.append(g.joined(separator: ", ")) }
      }
      guard !glosses.isEmpty else { continue }
      let seq = Int((word["id"] as? String) ?? "") ?? i
      let common = ((word["kanji"] as? [[String: Any]])?.first?["common"] as? Bool) ?? false
      let heads = kanji.isEmpty ? kana : kanji
      for head in heads {
        try w.addTerm(
          expression: head, reading: kanji.isEmpty ? head : firstKana,
          pos: pos.joined(separator: " "),
          glosses: glosses, score: common ? 10 : 0, sequence: seq)
      }
    }
  }
}
