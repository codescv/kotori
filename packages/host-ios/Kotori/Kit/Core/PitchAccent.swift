import Foundation

/// NHK-style pitch accent pattern classification.
public enum PitchAccentKind: String, Sendable, Codable {
  case heiban = "平板"
  case atamadaka = "頭高"
  case nakadaka = "中高"
  case odaka = "尾高"

  public var romaji: String {
    switch self {
    case .heiban: return "heiban"
    case .atamadaka: return "atamadaka"
    case .nakadaka: return "nakadaka"
    case .odaka: return "odaka"
    }
  }
}

/// A computed pitch-accent graph: one high/low value per mora plus the trailing particle.
public struct PitchAccentPattern: Hashable, Sendable {
  public let reading: String
  public let morae: [String]
  /// Downstep position (0 = no downstep / 平板).
  public let downstep: Int
  /// `true` = high for each mora.
  public let levels: [Bool]
  /// Level of the following particle (が/は), the only way 平板 and 尾高 differ.
  public let particleHigh: Bool
  public let kind: PitchAccentKind

  /// `LHHL`-style string including the particle as the final character.
  public var notation: String {
    return (levels + [particleHigh]).map { $0 ? "H" : "L" }.joined()
  }
}

/// Mora-level pitch-accent computation (Tokyo dialect rules).
public enum PitchAccent {
  /// Computes the pitch pattern of `reading` with downstep `position`.
  ///
  /// Rules: position 0 (平板) = L H H … (particle H); position 1 (頭高) = H L L … (particle L);
  /// position n == mora count (尾高) = L H … H (particle L); otherwise (中高) L H … H(n) L …
  public static func pattern(reading: String, downstep position: Int) -> PitchAccentPattern {
    let morae = Kana.morae(Kana.toHiragana(reading))
    let n = morae.count
    let p = max(0, min(position, n))
    var levels: [Bool] = []
    for i in 0..<n {
      let mora = i + 1
      if p == 0 {
        levels.append(mora != 1 || n == 1 ? true : false)
      } else if p == 1 {
        levels.append(mora == 1)
      } else {
        levels.append(mora != 1 && mora <= p)
      }
    }
    // A single-mora heiban word (e.g. 日 ひ⁰) is low then rises to the particle.
    if p == 0 && n == 1 { levels = [false] }
    let particleHigh = p == 0
    let kind: PitchAccentKind
    if p == 0 {
      kind = .heiban
    } else if p == 1 {
      kind = .atamadaka
    } else if p == n {
      kind = .odaka
    } else {
      kind = .nakadaka
    }
    return PitchAccentPattern(
      reading: reading, morae: morae, downstep: p, levels: levels, particleHigh: particleHigh,
      kind: kind)
  }

  /// Downstep position from an `H`/`L` pattern string (`LHL` → 2, `HLL` → 1, `LHH` → 0).
  public static func position(fromPattern pattern: String) -> Int? {
    let p = Array(pattern.trimmingCharacters(in: .whitespaces).uppercased())
    guard !p.isEmpty, p.allSatisfy({ $0 == "H" || $0 == "L" }) else { return nil }
    for i in 0..<(p.count - 1) where p[i] == "H" && p[i + 1] == "L" { return i + 1 }
    return p == ["H"] ? 1 : 0
  }

  /// Polyline points (in unit coordinates) for drawing the step diagram: x in mora steps,
  /// y = 0 for high and 1 for low; includes the particle as the last point.
  public static func diagramPoints(_ pattern: PitchAccentPattern) -> [(x: Double, y: Double)] {
    var pts: [(x: Double, y: Double)] = []
    for (i, high) in (pattern.levels + [pattern.particleHigh]).enumerated() {
      pts.append((x: Double(i), y: high ? 0 : 1))
    }
    return pts
  }

  /// SVG markup of the NHK-style step diagram (used for Anki export and sharing). Attributes are
  /// single-quoted so the markup embeds in TSV/CSV fields without quoting.
  public static func svg(_ pattern: PitchAccentPattern, step: Double = 22, height: Double = 30)
    -> String
  {
    let pts = diagramPoints(pattern)
    let pad = 6.0
    let width = Double(pts.count) * step + pad
    func xy(_ p: (x: Double, y: Double)) -> (String, String) {
      return (
        String(format: "%.1f", pad + p.x * step),
        String(format: "%.1f", pad + p.y * (height - 2 * pad))
      )
    }
    let color = "#d95d39"
    var s = "<svg xmlns='http://www.w3.org/2000/svg' width='\(Int(width))' height='\(Int(height))'>"
    let line = pts.dropLast().map { p -> String in
      let (x, y) = xy(p)
      return "\(x),\(y)"
    }.joined(separator: " ")
    s += "<polyline fill='none' stroke='\(color)' stroke-width='2' points='\(line)'/>"
    if pts.count >= 2 {
      let (x1, y1) = xy(pts[pts.count - 2])
      let (x2, y2) = xy(pts[pts.count - 1])
      s +=
        "<line stroke='\(color)' stroke-dasharray='3,2' stroke-width='1.5' x1='\(x1)' y1='\(y1)' x2='\(x2)' y2='\(y2)'/>"
    }
    for (i, p) in pts.enumerated() {
      let (x, y) = xy(p)
      let fill = i == pts.count - 1 ? "#ffffff" : color
      s += "<circle cx='\(x)' cy='\(y)' r='3.5' fill='\(fill)' stroke='\(color)'/>"
    }
    s += "</svg>"
    return s
  }
}
