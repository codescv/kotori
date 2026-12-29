import Foundation

/// Dictionary-form classes plus intermediate inflection classes used by the deinflector.
public enum WordClass: String, CaseIterable, Sendable, Comparable {
  // Dictionary (lookup) classes.
  case v1, v5, vk, vs, vz
  case adjI = "adj-i"
  // Intermediate classes (never returned as lookup candidates).
  case masu, masen, te, ta, nai, ba, tai, cond, tari, vol, imp, neg, adv, noun, sou, conj, nominal

  public static let dictionaryClasses: [WordClass] = [.v1, .v5, .vk, .vs, .vz, .adjI]
  public static let verbClasses: [WordClass] = [.v1, .v5, .vk, .vs, .vz]

  public var isDictionaryForm: Bool { WordClass.dictionaryClasses.contains(self) }

  public static func < (lhs: WordClass, rhs: WordClass) -> Bool { lhs.rawValue < rhs.rawValue }
}

/// One suffix rewrite rule: `from` (in one of `inClasses`) → `to` (in `outClasses`).
public struct DeinflectRule: Hashable, Sendable {
  public let from: String
  public let to: String
  public let inClasses: [WordClass]
  public var outClasses: [WordClass]
  public let reason: String
}

/// A single deinflection candidate.
public struct Deinflection: Hashable, Sendable {
  public let term: String
  /// Empty means "any class" (the raw input).
  public let wordClasses: [WordClass]
  /// Reasons in surface → lemma order.
  public let reasons: [String]
  /// Intermediate forms, surface first, term last.
  public let path: [String]
}

/// A deinflection candidate for a prefix of a longer text (for tap scanning).
public struct PrefixDeinflection: Hashable, Sendable {
  public let surface: String
  /// Length of `surface` in Characters.
  public let matchedLength: Int
  public let term: String
  public let wordClasses: [WordClass]
  public let reasons: [String]
}

/// Clean-room rule-based Japanese deinflector (ported from Kotori's `clean-deinflector.ts`).
///
/// Covers 五段/一段/カ変/サ変/ザ変/形容詞 paradigms: polite ます/ません/ました, て/た, ない/なかった,
/// potential, passive, causative, causative-passive, volitional, imperative, ば/たら/たり conditionals,
/// たい, ちゃう/ちまう, ている/てる, ておく/とく, てしまう, ず/ぬ/ん, ねえ, そう, すぎる, さ and more.
/// Rules are applied breadth-first so the shortest derivation of each (term, classes) pair wins.
public final class Deinflector: @unchecked Sendable {
  public static let shared = Deinflector()

  public static let maxDepth = 8
  private static let maxStates = 2000

  public let rules: [DeinflectRule]
  private let rulesByLastChar: [Character: [DeinflectRule]]

  public init() {
    let built = Deinflector.mergeRules(Deinflector.buildRules())
    rules = built
    var map: [Character: [DeinflectRule]] = [:]
    for r in built {
      guard let last = r.from.last else { continue }
      map[last, default: []].append(r)
    }
    rulesByLastChar = map
  }

  /// Deinflects `word` into candidate dictionary forms. The input itself is always first.
  public func deinflect(_ word: String) -> [Deinflection] {
    guard !word.isEmpty else { return [] }
    struct State {
      let term: String
      let classes: [WordClass]
      let reasons: [String]
      let path: [String]
    }
    func key(_ term: String, _ classes: [WordClass]) -> String {
      return term + "\u{0}" + classes.map(\.rawValue).sorted().joined(separator: ",")
    }
    var results = [Deinflection(term: word, wordClasses: [], reasons: [], path: [word])]
    var seenStates: Set<String> = [key(word, [])]
    var seenResults: Set<String> = []
    var frontier = [State(term: word, classes: [], reasons: [], path: [word])]
    var depth = 0
    while depth < Deinflector.maxDepth && !frontier.isEmpty {
      var next: [State] = []
      for state in frontier {
        guard let last = state.term.last, let bucket = rulesByLastChar[last] else { continue }
        for r in bucket {
          guard state.term.hasSuffix(r.from) else { continue }
          if !state.classes.isEmpty && !state.classes.contains(where: r.inClasses.contains) {
            continue
          }
          let term = String(state.term.dropLast(r.from.count)) + r.to
          if term.isEmpty { continue }
          let k = key(term, r.outClasses)
          if seenStates.contains(k) { continue }
          if seenStates.count >= Deinflector.maxStates { return results }
          seenStates.insert(k)
          let child = State(
            term: term, classes: r.outClasses, reasons: state.reasons + [r.reason],
            path: state.path + [term])
          next.append(child)
          let finals = r.outClasses.filter(\.isDictionaryForm)
          if finals.isEmpty { continue }
          let rk = key(term, finals)
          if seenResults.contains(rk) { continue }
          seenResults.insert(rk)
          results.append(
            Deinflection(term: term, wordClasses: finals, reasons: child.reasons, path: child.path))
        }
      }
      frontier = next
      depth += 1
    }
    return results
  }

  /// Deinflects every prefix of `text` (longest first) for tap scanning.
  public func scanPrefixes(_ text: String, maxLength: Int = 16) -> [PrefixDeinflection] {
    let chars = Array(text)
    let limit = min(maxLength, chars.count)
    guard limit > 0 else { return [] }
    var results: [PrefixDeinflection] = []
    var index: [String: Int] = [:]
    for n in stride(from: limit, through: 1, by: -1) {
      let surface = String(chars[0..<n])
      for d in deinflect(surface) {
        let k = d.term + "\u{0}\(n)"
        if let idx = index[k] {
          let prev = results[idx]
          var merged = prev.wordClasses
          if prev.wordClasses.isEmpty || d.wordClasses.isEmpty {
            merged = []
          } else {
            for c in d.wordClasses where !merged.contains(c) { merged.append(c) }
          }
          results[idx] = PrefixDeinflection(
            surface: prev.surface, matchedLength: prev.matchedLength, term: prev.term,
            wordClasses: merged, reasons: prev.reasons)
          continue
        }
        index[k] = results.count
        results.append(
          PrefixDeinflection(
            surface: surface, matchedLength: n, term: d.term, wordClasses: d.wordClasses,
            reasons: d.reasons))
      }
    }
    return results
  }

  // MARK: - POS filtering

  private static let nonInflectingPOS: Set<String> = [
    "n", "noun", "pn", "pron", "pronoun", "name", "proper", "adv", "adv-to", "adverb", "exp",
    "expr",
    "expression", "phrase", "proverb", "idiom", "int", "intj", "interj", "interjection", "prt",
    "particle", "conj", "conjunction", "pref", "prefix", "suf", "suffix", "ctr", "counter", "num",
    "numeral", "det", "article", "aux", "aux-v", "aux-adj", "cop", "cop-da", "unc", "character",
    "symbol", "punct", "romanization", "classifier", "postp", "postposition", "adnominal",
  ]

  private enum PosToken {
    case cls(WordClass)
    case verb, other
  }

  private static func classify(_ token: String) -> PosToken? {
    if token == "v1" || token == "v1-s" || token == "ichidan" { return .cls(.v1) }
    if token.hasPrefix("v5") || token == "godan" { return .cls(.v5) }
    if token == "vk" || token == "kuru" { return .cls(.vk) }
    if token == "vs" || token.hasPrefix("vs-") || token == "suru" { return .cls(.vs) }
    if token == "vz" || token == "zuru" { return .cls(.vz) }
    if ["adj-i", "adj-ix", "adj", "adjective", "i-adj"].contains(token) { return .cls(.adjI) }
    if ["v", "verb", "vt", "vi"].contains(token) { return .verb }
    if nonInflectingPOS.contains(token) { return .other }
    if token.hasPrefix("v2") || token.hasPrefix("v3") || token.hasPrefix("v4") || token == "vn"
      || token == "vr"
    {
      return .other
    }
    if token.hasPrefix("adj-") || token.hasPrefix("n-") || token.hasPrefix("adv-") { return .other }
    return nil
  }

  /// Whether a dictionary row with JMdict-style POS `rules` accepts a candidate with `classes`.
  public static func classesMatch(_ classes: [WordClass], posTags: String) -> Bool {
    if classes.isEmpty { return true }
    let tokens = posTags.lowercased().split(whereSeparator: { " ,;|/\t".contains($0) }).map(
      String.init)
    var accepted: Set<WordClass> = []
    var genericVerb = false
    var recognised = false
    for t in tokens {
      guard let kind = classify(t) else { continue }
      recognised = true
      switch kind {
      case .verb: genericVerb = true
      case .cls(let c): accepted.insert(c)
      case .other: break
      }
    }
    if !recognised { return true }
    if genericVerb && !WordClass.verbClasses.contains(where: accepted.contains) {
      accepted.formUnion(WordClass.verbClasses)
    }
    return classes.contains(where: accepted.contains)
  }

  // MARK: - Rule table

  private struct VerbRow {
    var cls: WordClass
    var dict: String
    var mizen: String?
    var renyo: String?
    var te: String
    var ta: String
    var ba: String?
    var imp: [String] = []
    var vol: String?
    var passive: String?
    var causative: String?
    var potential: [String] = []
    var causPassShort: String?
  }

  private static let godan: [(String, String, String, String, String, String, String)] = [
    ("う", "わ", "い", "え", "お", "って", "った"),
    ("く", "か", "き", "け", "こ", "いて", "いた"),
    ("ぐ", "が", "ぎ", "げ", "ご", "いで", "いだ"),
    ("す", "さ", "し", "せ", "そ", "して", "した"),
    ("つ", "た", "ち", "て", "と", "って", "った"),
    ("ぬ", "な", "に", "ね", "の", "んで", "んだ"),
    ("ぶ", "ば", "び", "べ", "ぼ", "んで", "んだ"),
    ("む", "ま", "み", "め", "も", "んで", "んだ"),
    ("る", "ら", "り", "れ", "ろ", "って", "った"),
  ]

  private static func buildRules() -> [DeinflectRule] {
    var draft: [DeinflectRule] = []
    func rule(
      _ from: String, _ to: String, _ inC: [WordClass], _ outC: [WordClass], _ reason: String
    ) {
      draft.append(
        DeinflectRule(from: from, to: to, inClasses: inC, outClasses: outC, reason: reason))
    }

    var rows: [VerbRow] = [
      VerbRow(
        cls: .v1, dict: "る", mizen: "", renyo: "", te: "て", ta: "た", ba: "れば", imp: ["ろ"],
        vol: "よう", passive: "られる", causative: "させる", potential: ["られる", "れる"])
    ]
    for (dict, a, i, e, o, te, ta) in godan {
      rows.append(
        VerbRow(
          cls: .v5, dict: dict, mizen: a, renyo: i, te: te, ta: ta, ba: e + "ば", imp: [e],
          vol: o + "う", passive: a + "れる", causative: a + "せる", potential: [e + "る"],
          causPassShort: dict == "す" ? nil : a + "される"))
    }
    rows.append(VerbRow(cls: .v5, dict: "行く", te: "行って", ta: "行った"))
    rows.append(VerbRow(cls: .v5, dict: "いく", te: "いって", ta: "いった"))
    rows.append(
      VerbRow(
        cls: .vk, dict: "来る", mizen: "来", renyo: "来", te: "来て", ta: "来た", ba: "来れば",
        imp: ["来い"], vol: "来よう", passive: "来られる", causative: "来させる",
        potential: ["来られる", "来れる"]))
    rows.append(
      VerbRow(
        cls: .vk, dict: "くる", mizen: "こ", renyo: "き", te: "きて", ta: "きた", ba: "くれば",
        imp: ["こい"], vol: "こよう", passive: "こられる", causative: "こさせる",
        potential: ["こられる", "これる"]))
    rows.append(
      VerbRow(
        cls: .vs, dict: "する", mizen: "し", renyo: "し", te: "して", ta: "した", ba: "すれば",
        imp: ["しろ", "せよ"], vol: "しよう", passive: "される", causative: "させる"))
    rows.append(
      VerbRow(
        cls: .vz, dict: "ずる", mizen: "じ", renyo: "じ", te: "じて", ta: "じた", ba: "ずれば",
        imp: ["じろ", "ぜよ"], vol: "じよう"))

    func chauOf(_ te: String) -> String {
      let stem = String(te.dropLast())
      return te.hasSuffix("で") ? stem + "じゃう" : stem + "ちゃう"
    }

    for row in rows {
      let out = [row.cls]
      let dict = row.dict
      rule(row.te, dict, [.te], out, "te")
      rule(row.ta, dict, [.ta], out, "past")
      rule(chauOf(row.te), dict, [.v5], out, "chau (te-shimau)")
      if let m = row.mizen { rule(m + "ない", dict, [.nai], out, "negative") }
      if let r = row.renyo {
        rule(r + "ます", dict, [.masu], out, "polite")
        rule(r + "たい", dict, [.tai], out, "desiderative (tai)")
      }
      if let ba = row.ba { rule(ba, dict, [.ba], out, "conditional (ba)") }
      for imp in row.imp { rule(imp, dict, [.imp], out, "imperative") }
      if let vol = row.vol { rule(vol, dict, [.vol], out, "volitional") }
      if let passive = row.passive {
        rule(
          passive, dict, [.v1], out,
          row.potential.contains(passive) ? "passive/potential" : "passive")
      }
      for pot in row.potential where pot != row.passive {
        rule(pot, dict, [.v1], out, "potential")
      }
      if let c = row.causative { rule(c, dict, [.v1], out, "causative") }
      if let cp = row.causPassShort { rule(cp, dict, [.v1], out, "causative-passive") }
    }

    // サ変 specials.
    rule("できる", "する", [.v1], [.vs], "potential")
    rule("せず", "する", [.neg], [.vs], "negative (zu)")
    rule("せぬ", "する", [.neg], [.vs], "negative (nu)")
    rule("せん", "する", [.neg], [.vs], "negative (n)")
    rule("する", "", [.vs], [.vs], "suru-noun")

    // 五段 special honorific verbs (くださる, なさる, いらっしゃる, おっしゃる, ござる).
    rule("さいます", "さる", [.masu], [.v5], "polite")
    rule("ゃいます", "ゃる", [.masu], [.v5], "polite")
    rule("ざいます", "ざる", [.masu], [.v5], "polite")
    rule("さい", "さる", [.imp], [.v5], "imperative")
    rule("ゃい", "ゃる", [.imp], [.v5], "imperative")

    // Adjective-type conjugation shared by 形容詞 and the ない / たい auxiliaries.
    for (p, cls) in [("", WordClass.adjI), ("な", .nai), ("た", .tai)] {
      rule(p + "かった", p + "い", [.ta], [cls], "past")
      rule(p + "くて", p + "い", [.te], [cls], "te")
      rule(p + "ければ", p + "い", [.ba], [cls], "conditional (ba)")
      rule(p + "く", p + "い", [.adv], [cls], "adverbial")
    }
    rule("くない", "い", [.nai], [.adjI], "negative")
    rule("たくない", "たい", [.nai], [.tai], "negative")
    rule("さ", "い", [.noun], [.adjI], "nominal (sa)")
    rule("そう", "い", [.sou], [.adjI], "appearance (sou)")
    rule("なさそう", "ない", [.sou], [.nai], "appearance (sou)")
    rule("たそう", "たい", [.sou], [.tai], "appearance (sou)")
    rule("かろう", "い", [.vol], [.adjI], "presumptive")
    rule("すぎる", "い", [.v1], [.adjI], "excess (sugiru)")
    // いい / よい conjugate on the よ- stem.
    rule("よかった", "いい", [.ta], [.adjI], "past")
    rule("よくて", "いい", [.te], [.adjI], "te")
    rule("よければ", "いい", [.ba], [.adjI], "conditional (ba)")
    rule("よく", "いい", [.adv], [.adjI], "adverbial")
    rule("よくない", "いい", [.nai], [.adjI], "negative")
    rule("よさそう", "いい", [.sou], [.adjI], "appearance (sou)")

    // Polite ます inflections.
    rule("ました", "ます", [.ta], [.masu], "past")
    rule("ませんでした", "ません", [.ta], [.masen], "past")
    rule("ません", "ます", [.masen], [.masu], "negative")
    rule("ましょう", "ます", [.vol], [.masu], "volitional")
    rule("まして", "ます", [.te], [.masu], "te")
    rule("ませ", "ます", [.imp], [.masu], "imperative")

    // たら / たり are built on the past form.
    rule("たら", "た", [.cond], [.ta], "conditional (tara)")
    rule("だら", "だ", [.cond], [.ta], "conditional (tara)")
    rule("たり", "た", [.tari], [.ta], "listing (tari)")
    rule("だり", "だ", [.tari], [.ta], "listing (tari)")

    // Auxiliaries attached to the te-form (and colloquial contractions).
    let teAux: [(String, String, WordClass, String)] = [
      ("ている", "でいる", .v1, "te-iru"),
      ("てる", "でる", .v1, "te-iru (contracted -teru)"),
      ("ておく", "でおく", .v5, "te-oku"),
      ("とく", "どく", .v5, "te-oku (contracted -toku)"),
      ("てしまう", "でしまう", .v5, "te-shimau"),
      ("ちまう", "じまう", .v5, "te-shimau (contracted -chimau)"),
      ("てるん", "でるん", .nominal, "te-iru-no (contracted -terun)"),
      ("てん", "でん", .nominal, "te-iru-no (contracted -ten)"),
      ("ちゃ", "じゃ", .conj, "te-wa (contracted -cha)"),
      ("ては", "では", .conj, "te-wa"),
      ("ても", "でも", .conj, "te-mo"),
    ]
    for (unvoiced, voiced, cls, reason) in teAux {
      rule(unvoiced, "て", [cls], [.te], reason)
      rule(voiced, "で", [cls], [.te], reason)
    }
    rule("なくっちゃ", "なくて", [.conj], [.te], "te-wa (contracted -kuccha)")

    // Negative endings and colloquial negatives.
    rule("ず", "ない", [.neg], [.nai], "negative (zu)")
    rule("ぬ", "ない", [.neg], [.nai], "negative (nu)")
    rule("ん", "ない", [.neg], [.nai], "negative (colloquial -n)")
    rule("んない", "らない", [.nai], [.nai, .adjI], "negative (colloquial -nnai)")
    rule("ねえ", "ない", [.nai], [.nai], "negative (colloquial -nee)")
    rule("ねぇ", "ない", [.nai], [.nai], "negative (colloquial -nee)")
    rule("ねー", "ない", [.nai], [.nai], "negative (colloquial -nee)")

    // Colloquial conditional contractions.
    rule("りゃ", "れば", [.ba], [.ba], "conditional (contracted -rya)")
    rule("きゃ", "ければ", [.ba], [.ba], "conditional (contracted -kya)")
    rule("けりゃ", "ければ", [.ba], [.ba], "conditional (contracted -kerya)")
    rule("きゃ", "けば", [.ba], [.ba], "conditional (contracted -kya)")
    rule("ぎゃ", "げば", [.ba], [.ba], "conditional (contracted -gya)")
    rule("びゃ", "べば", [.ba], [.ba], "conditional (contracted -bya)")
    rule("みゃ", "めば", [.ba], [.ba], "conditional (contracted -mya)")
    rule("ねば", "ない", [.ba], [.nai], "negative conditional (neba)")
    return draft
  }

  /// Merges rules differing only in `outClasses` so one rewrite yields one candidate.
  private static func mergeRules(_ rules: [DeinflectRule]) -> [DeinflectRule] {
    var merged: [DeinflectRule] = []
    var byKey: [String: Int] = [:]
    for r in rules {
      let k = [r.from, r.to, r.inClasses.map(\.rawValue).joined(separator: ","), r.reason].joined(
        separator: "\u{0}")
      if let idx = byKey[k] {
        for c in r.outClasses where !merged[idx].outClasses.contains(c) {
          merged[idx].outClasses.append(c)
        }
      } else {
        byKey[k] = merged.count
        merged.append(r)
      }
    }
    return merged
  }
}
