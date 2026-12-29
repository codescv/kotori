import SwiftUI

/// Kotori Material-3-minimalist palette (`#8ab49a` muted sage green seed).
public enum KotoriTheme {
  public static let sage = Color(red: 0x8A / 255, green: 0xB4 / 255, blue: 0x9A / 255)
  public static let sageDark = Color(red: 0x3E / 255, green: 0x6B / 255, blue: 0x52 / 255)
  public static let highlight = Color(red: 0xF4 / 255, green: 0xD0 / 255, blue: 0x6F / 255)
  public static let surface = Color(.secondarySystemBackground)
  public static let pitchHigh = Color(red: 0xD9 / 255, green: 0x5D / 255, blue: 0x39 / 255)
}

/// Wrapping flow layout for token runs (SwiftUI `Layout`).
public struct FlowLayout: Layout {
  public var spacing: CGFloat
  public var lineSpacing: CGFloat

  public init(spacing: CGFloat = 0, lineSpacing: CGFloat = 4) {
    self.spacing = spacing
    self.lineSpacing = lineSpacing
  }

  public func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ())
    -> CGSize
  {
    let maxWidth = proposal.width ?? .infinity
    var x: CGFloat = 0
    var y: CGFloat = 0
    var lineHeight: CGFloat = 0
    var widest: CGFloat = 0
    for v in subviews {
      let size = v.sizeThatFits(.unspecified)
      if x > 0 && x + size.width > maxWidth {
        y += lineHeight + lineSpacing
        x = 0
        lineHeight = 0
      }
      x += size.width + spacing
      lineHeight = max(lineHeight, size.height)
      widest = max(widest, x)
    }
    return CGSize(width: min(widest, maxWidth), height: y + lineHeight)
  }

  public func placeSubviews(
    in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()
  ) {
    var x = bounds.minX
    var y = bounds.minY
    var lineHeight: CGFloat = 0
    var line: [(LayoutSubview, CGSize, CGFloat)] = []
    func flush() {
      for (v, size, vx) in line {
        // Bottom-align so furigana-bearing tokens share a baseline.
        v.place(
          at: CGPoint(x: vx, y: y + lineHeight - size.height), proposal: ProposedViewSize(size))
      }
      line.removeAll()
    }
    for v in subviews {
      let size = v.sizeThatFits(.unspecified)
      if x > bounds.minX && x + size.width > bounds.maxX {
        flush()
        y += lineHeight + lineSpacing
        x = bounds.minX
        lineHeight = 0
      }
      line.append((v, size, x))
      x += size.width + spacing
      lineHeight = max(lineHeight, size.height)
    }
    flush()
  }
}

/// Renders ruby segments with furigana above kanji runs.
public struct RubyText: View {
  public let segments: [RubySegment]
  public var fontSize: CGFloat
  public var showFurigana: Bool
  public var color: Color

  public init(
    _ segments: [RubySegment], fontSize: CGFloat = 20, showFurigana: Bool = true,
    color: Color = .primary
  ) {
    self.segments = segments
    self.fontSize = fontSize
    self.showFurigana = showFurigana
    self.color = color
  }

  public var body: some View {
    HStack(alignment: .bottom, spacing: 0) {
      ForEach(Array(segments.enumerated()), id: \.offset) { _, seg in
        VStack(spacing: 0) {
          if showFurigana {
            Text(seg.ruby ?? " ")
              .font(.system(size: fontSize * 0.48))
              .foregroundStyle(seg.ruby == nil ? .clear : color.opacity(0.8))
              .lineLimit(1)
              .fixedSize()
          }
          Text(seg.base)
            .font(.system(size: fontSize))
            .foregroundStyle(color)
            .fixedSize()
        }
      }
    }
  }
}

/// Tappable tokenized Japanese text with optional furigana.
public struct InteractiveText: View {
  public let tokens: [Token]
  public var fontSize: CGFloat
  public var showFurigana: Bool
  public var highlighted: Range<Int>?
  public var color: Color
  public var onTap: (Token) -> Void

  public init(
    tokens: [Token], fontSize: CGFloat = 20, showFurigana: Bool = true,
    highlighted: Range<Int>? = nil,
    color: Color = .primary, onTap: @escaping (Token) -> Void
  ) {
    self.tokens = tokens
    self.fontSize = fontSize
    self.showFurigana = showFurigana
    self.highlighted = highlighted
    self.color = color
    self.onTap = onTap
  }

  public var body: some View {
    FlowLayout(spacing: 0, lineSpacing: 2) {
      ForEach(tokens) { token in
        let isHit =
          highlighted.map { $0.overlaps(token.start..<max(token.end, token.start + 1)) } ?? false
        RubyText(token.ruby, fontSize: fontSize, showFurigana: showFurigana, color: color)
          .padding(.horizontal, token.isWord ? 1 : 0)
          .background(
            RoundedRectangle(cornerRadius: 4)
              .fill(isHit ? KotoriTheme.highlight.opacity(0.55) : Color.clear)
          )
          .contentShape(Rectangle())
          .onTapGesture { if token.isWord { onTap(token) } }
          .accessibilityLabel(token.surface)
          .accessibilityHint(token.reading)
      }
    }
  }
}

/// NHK-style pitch-accent step diagram drawn with `Canvas`.
public struct PitchAccentView: View {
  public let pattern: PitchAccentPattern
  public var step: CGFloat = 22
  public var height: CGFloat = 26

  public init(pattern: PitchAccentPattern, step: CGFloat = 22, height: CGFloat = 26) {
    self.pattern = pattern
    self.step = step
    self.height = height
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      Canvas { ctx, size in
        let pts = PitchAccent.diagramPoints(pattern).map { p in
          CGPoint(x: step / 2 + CGFloat(p.x) * step, y: 5 + CGFloat(p.y) * (size.height - 10))
        }
        guard pts.count >= 1 else { return }
        var path = Path()
        path.move(to: pts[0])
        for p in pts.dropFirst().dropLast() { path.addLine(to: p) }
        ctx.stroke(path, with: .color(KotoriTheme.pitchHigh), lineWidth: 2)
        if pts.count >= 2 {
          var dashed = Path()
          dashed.move(to: pts[pts.count - 2])
          dashed.addLine(to: pts[pts.count - 1])
          ctx.stroke(
            dashed, with: .color(KotoriTheme.pitchHigh),
            style: StrokeStyle(lineWidth: 1.5, dash: [3, 2]))
        }
        for (i, p) in pts.enumerated() {
          let r: CGFloat = 4
          let rect = CGRect(x: p.x - r, y: p.y - r, width: 2 * r, height: 2 * r)
          if i == pts.count - 1 {
            ctx.fill(Path(ellipseIn: rect), with: .color(Color(.systemBackground)))
            ctx.stroke(Path(ellipseIn: rect), with: .color(KotoriTheme.pitchHigh), lineWidth: 1.5)
          } else {
            ctx.fill(Path(ellipseIn: rect), with: .color(KotoriTheme.pitchHigh))
          }
        }
      }
      .frame(width: step * CGFloat(pattern.morae.count + 1), height: height)
      HStack(spacing: 0) {
        ForEach(Array(pattern.morae.enumerated()), id: \.offset) { _, m in
          Text(m).font(.system(size: 12)).frame(width: step)
        }
        Text("[\(pattern.downstep)] \(pattern.kind.rawValue)")
          .font(.caption2).foregroundStyle(.secondary).fixedSize()
          .padding(.leading, 4)
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Pitch accent \(pattern.kind.romaji) \(pattern.downstep)")
  }
}

/// A transient message banner.
public struct ToastView: View {
  let message: String

  public var body: some View {
    Text(message)
      .font(.callout)
      .padding(.horizontal, 16)
      .padding(.vertical, 10)
      .background(.ultraThinMaterial, in: Capsule())
      .shadow(radius: 4)
      .padding(.bottom, 80)
  }
}
