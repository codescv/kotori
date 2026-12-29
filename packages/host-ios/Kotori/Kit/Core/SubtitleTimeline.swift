import Foundation

/// Playback-time logic over a subtitle track: sync offset, active cue lookup, prev/next seeking,
/// repeat-line ranges, Auto-Pause boundary detection, transcript search and dual-track pairing.
public struct SubtitleTimeline: Sendable {
  public let cues: [SubtitleCue]
  /// Positive offset delays subtitles (cue shown at `startMs + offsetMs` on the video clock).
  public var offsetMs: Int

  public init(cues: [SubtitleCue], offsetMs: Int = 0) {
    self.cues = cues.sorted { $0.startMs < $1.startMs }
    self.offsetMs = offsetMs
  }

  public init(track: SubtitleTrack, offsetMs: Int = 0) {
    self.init(cues: track.cues, offsetMs: offsetMs)
  }

  /// Video-clock start/end of `cue` after applying the offset.
  public func displayStart(_ cue: SubtitleCue) -> Int { cue.startMs + offsetMs }
  public func displayEnd(_ cue: SubtitleCue) -> Int { cue.endMs + offsetMs }

  /// All cues visible at video time `timeMs` (overlapping cues are all returned, in start order).
  public func activeCues(at timeMs: Int) -> [SubtitleCue] {
    let t = timeMs - offsetMs
    // Binary search for the first cue starting after t, then scan back over overlaps.
    var lo = 0
    var hi = cues.count
    while lo < hi {
      let mid = (lo + hi) / 2
      if cues[mid].startMs <= t { lo = mid + 1 } else { hi = mid }
    }
    var out: [SubtitleCue] = []
    var i = lo - 1
    while i >= 0 {
      let c = cues[i]
      if c.startMs <= t && t < c.endMs { out.append(c) }
      // Cues longer than 60 s are unusual; stop scanning once far enough back.
      if t - c.startMs > 60_000 { break }
      i -= 1
    }
    return out.reversed()
  }

  /// The primary active cue (latest-starting) at `timeMs`.
  public func cue(at timeMs: Int) -> SubtitleCue? { activeCues(at: timeMs).last }

  /// The most recent cue that started at or before `timeMs` (even if it has ended).
  public func lastStartedCue(at timeMs: Int) -> SubtitleCue? {
    let t = timeMs - offsetMs
    return cues.last(where: { $0.startMs <= t })
  }

  /// The next cue starting strictly after `timeMs` (+ a small epsilon so repeated taps advance).
  public func nextCue(after timeMs: Int) -> SubtitleCue? {
    let t = timeMs - offsetMs
    return cues.first(where: { $0.startMs > t + 50 })
  }

  /// The previous line: if more than `restartThresholdMs` into the current line, restarts it;
  /// otherwise jumps to the line before it.
  public func previousCue(before timeMs: Int, restartThresholdMs: Int = 1_000) -> SubtitleCue? {
    let t = timeMs - offsetMs
    guard let currentIdx = cues.lastIndex(where: { $0.startMs <= t }) else { return nil }
    let current = cues[currentIdx]
    if t - current.startMs > restartThresholdMs { return current }
    return currentIdx > 0 ? cues[currentIdx - 1] : current
  }

  /// Video-clock seek target for `cue` (its displayed start).
  public func seekTime(for cue: SubtitleCue) -> Int { max(0, displayStart(cue)) }

  /// The `[start, end)` video-clock range to loop for Repeat Line.
  public func repeatRange(for cue: SubtitleCue) -> ClosedRange<Int> {
    return max(0, displayStart(cue))...max(0, displayEnd(cue))
  }

  /// Auto-Pause: returns the cue whose displayed end was crossed moving from `previousMs` to
  /// `currentMs` during normal playback (ignores seeks larger than `maxStepMs`).
  public func autoPauseCue(previousMs: Int, currentMs: Int, maxStepMs: Int = 1_500) -> SubtitleCue?
  {
    guard currentMs > previousMs, currentMs - previousMs <= maxStepMs else { return nil }
    let lead = 80  // pause slightly before the line disappears
    return cues.first { c in
      let end = displayEnd(c) - lead
      return previousMs < end && end <= currentMs
    }
  }

  /// Case/kana-insensitive transcript search.
  public func search(_ query: String) -> [SubtitleCue] {
    let q = Kana.toHiragana(query.trimmingCharacters(in: .whitespacesAndNewlines)).lowercased()
    guard !q.isEmpty else { return cues }
    return cues.filter { Kana.toHiragana($0.text).lowercased().contains(q) }
  }

  /// Pairs a secondary-language cue with `primary` by maximum time overlap (dual subtitles).
  public static func pairedCue(for primary: SubtitleCue, in secondary: SubtitleTimeline)
    -> SubtitleCue?
  {
    var best: SubtitleCue?
    var bestOverlap = 0
    let ps = primary.startMs
    let pe = primary.endMs
    for c in secondary.cues {
      let s = c.startMs + secondary.offsetMs
      let e = c.endMs + secondary.offsetMs
      if s >= pe { break }
      let overlap = min(pe, e) - max(ps, s)
      if overlap > bestOverlap {
        bestOverlap = overlap
        best = c
      }
    }
    return best
  }

  /// Shifts every cue by `deltaMs` (for permanently re-timing a file).
  public func shifted(by deltaMs: Int) -> [SubtitleCue] {
    return cues.map { c in
      var c = c
      c.startMs = max(0, c.startMs + deltaMs)
      c.endMs = max(c.startMs + 1, c.endMs + deltaMs)
      return c
    }
  }

  /// Serialises cues back to SRT (used when exporting a re-timed or merged track).
  public static func srt(_ cues: [SubtitleCue]) -> String {
    func clock(_ ms: Int) -> String {
      let h = ms / 3_600_000
      let m = (ms / 60_000) % 60
      let s = (ms / 1000) % 60
      return String(format: "%02d:%02d:%02d,%03d", h, m, s, ms % 1000)
    }
    return cues.enumerated().map { i, c in
      "\(i + 1)\n\(clock(c.startMs)) --> \(clock(c.endMs))\n\(c.text)\n"
    }.joined(separator: "\n")
  }
}
