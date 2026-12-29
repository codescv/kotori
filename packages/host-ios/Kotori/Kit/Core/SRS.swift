import Foundation

/// Review grade buttons.
public enum ReviewRating: Int, Codable, CaseIterable, Sendable {
  case again = 1
  case hard = 2
  case good = 3
  case easy = 4

  public var label: String {
    switch self {
    case .again: return "Again"
    case .hard: return "Hard"
    case .good: return "Good"
    case .easy: return "Easy"
    }
  }
}

/// Scheduling algorithm choice.
public enum SchedulerKind: String, Codable, CaseIterable, Sendable {
  case fsrs = "FSRS"
  case sm2 = "SM-2"
}

/// Learning state of a card.
public enum CardState: String, Codable, Sendable {
  case new, learning, review, relearning
}

/// Scheduling memory for one card (supports both FSRS and SM-2 fields).
public struct SchedulingState: Hashable, Codable, Sendable {
  public var state: CardState = .new
  public var due: Date
  public var lastReview: Date?
  public var reps: Int = 0
  public var lapses: Int = 0
  /// FSRS stability (days) and difficulty (1–10).
  public var stability: Double = 0
  public var difficulty: Double = 0
  /// SM-2 ease factor and interval (days).
  public var easeFactor: Double = 2.5
  public var intervalDays: Double = 0

  public init(due: Date) {
    self.due = due
  }
}

/// FSRS-4.5 scheduler (Free Spaced Repetition Scheduler) with the published default weights.
public struct FSRS: Sendable {
  public static let defaultWeights: [Double] = [
    0.4872, 1.4003, 3.7145, 13.8206, 5.1618, 1.2298, 0.8975, 0.031, 1.6474, 0.1367, 1.0461, 2.1072,
    0.0793, 0.3246, 1.587, 0.2272, 2.8755,
  ]
  public static let decay = -0.5
  public static let factor = 19.0 / 81.0

  public var w: [Double]
  public var requestRetention: Double
  public var maximumInterval: Double

  public init(
    weights: [Double] = FSRS.defaultWeights, requestRetention: Double = 0.9,
    maximumInterval: Double = 36500
  ) {
    precondition(weights.count >= 17, "FSRS needs 17 weights")
    self.w = weights
    self.requestRetention = requestRetention
    self.maximumInterval = maximumInterval
  }

  public func initialStability(_ r: ReviewRating) -> Double { max(w[r.rawValue - 1], 0.1) }

  public func initialDifficulty(_ r: ReviewRating) -> Double {
    return clampD(w[4] - Double(r.rawValue - 3) * w[5])
  }

  /// Probability of recall after `elapsedDays` with stability `s`.
  public func retrievability(elapsedDays t: Double, stability s: Double) -> Double {
    guard s > 0 else { return 0 }
    return pow(1 + FSRS.factor * t / s, FSRS.decay)
  }

  /// Interval (days) at which retrievability decays to `requestRetention`.
  public func nextInterval(stability s: Double) -> Double {
    let raw = s / FSRS.factor * (pow(requestRetention, 1 / FSRS.decay) - 1)
    return min(max(1, raw.rounded()), maximumInterval)
  }

  public func nextDifficulty(_ d: Double, _ r: ReviewRating) -> Double {
    let next = d - w[6] * Double(r.rawValue - 3)
    // Mean reversion towards the "Easy" initial difficulty.
    return clampD(w[7] * initialDifficulty(.easy) + (1 - w[7]) * next)
  }

  public func nextRecallStability(d: Double, s: Double, r: Double, rating: ReviewRating) -> Double {
    let hardPenalty = rating == .hard ? w[15] : 1
    let easyBonus = rating == .easy ? w[16] : 1
    return s
      * (exp(w[8]) * (11 - d) * pow(s, -w[9]) * (exp((1 - r) * w[10]) - 1) * hardPenalty * easyBonus
        + 1)
  }

  public func nextForgetStability(d: Double, s: Double, r: Double) -> Double {
    let value = w[11] * pow(d, -w[12]) * (pow(s + 1, w[13]) - 1) * exp((1 - r) * w[14])
    return min(value, s)
  }

  /// Short-term (same-day) stability update used while learning/relearning.
  public func shortTermStability(s: Double, rating: ReviewRating) -> Double {
    // FSRS-4.5 has no short-term weights; keep stability unchanged for learning steps.
    return s
  }

  private func clampD(_ d: Double) -> Double { min(max(d, 1), 10) }

  /// Applies `rating` at `now`.
  public func review(_ state: SchedulingState, rating: ReviewRating, now: Date) -> SchedulingState {
    var next = state
    next.reps += 1
    let day: Double = 86_400
    switch state.state {
    case .new:
      next.stability = initialStability(rating)
      next.difficulty = initialDifficulty(rating)
      switch rating {
      case .again:
        next.state = .learning
        next.due = now.addingTimeInterval(60)
      case .hard:
        next.state = .learning
        next.due = now.addingTimeInterval(5 * 60)
      case .good:
        next.state = .learning
        next.due = now.addingTimeInterval(10 * 60)
      case .easy:
        next.state = .review
        let ivl = nextInterval(stability: next.stability)
        next.intervalDays = ivl
        next.due = now.addingTimeInterval(ivl * day)
      }
    case .learning, .relearning:
      next.difficulty = nextDifficulty(state.difficulty, rating)
      switch rating {
      case .again:
        next.due = now.addingTimeInterval(5 * 60)
      case .hard:
        next.due = now.addingTimeInterval(10 * 60)
      case .good, .easy:
        next.state = .review
        var ivl = nextInterval(stability: next.stability)
        if rating == .easy { ivl = max(ivl, nextInterval(stability: next.stability * w[16])) + 1 }
        next.intervalDays = ivl
        next.due = now.addingTimeInterval(ivl * day)
      }
    case .review:
      let elapsed = max(0, now.timeIntervalSince(state.lastReview ?? now) / day)
      let r = retrievability(elapsedDays: elapsed, stability: state.stability)
      next.difficulty = nextDifficulty(state.difficulty, rating)
      if rating == .again {
        next.lapses += 1
        next.state = .relearning
        next.stability = nextForgetStability(d: state.difficulty, s: state.stability, r: r)
        next.due = now.addingTimeInterval(10 * 60)
      } else {
        next.stability = nextRecallStability(
          d: state.difficulty, s: state.stability, r: r, rating: rating)
        var ivl = nextInterval(stability: next.stability)
        // Keep Hard < Good < Easy ordering.
        if rating == .hard { ivl = min(ivl, max(1, state.intervalDays * 1.2).rounded()) }
        next.intervalDays = ivl
        next.due = now.addingTimeInterval(ivl * day)
      }
    }
    next.lastReview = now
    return next
  }
}

/// Classic SuperMemo-2 scheduler.
public struct SM2: Sendable {
  public init() {}

  /// Maps a 4-button rating to an SM-2 quality grade (0–5).
  public static func quality(_ r: ReviewRating) -> Int {
    switch r {
    case .again: return 1
    case .hard: return 3
    case .good: return 4
    case .easy: return 5
    }
  }

  /// SM-2 ease-factor update: EF' = EF + (0.1 − (5−q)(0.08 + (5−q)·0.02)), floored at 1.3.
  public static func nextEase(_ ef: Double, quality q: Int) -> Double {
    let d = Double(5 - q)
    return max(1.3, ef + (0.1 - d * (0.08 + d * 0.02)))
  }

  public func review(_ state: SchedulingState, rating: ReviewRating, now: Date) -> SchedulingState {
    var next = state
    let q = SM2.quality(rating)
    next.reps += 1
    if q < 3 {
      next.lapses += state.state == .new ? 0 : 1
      next.intervalDays = 1
      next.state = state.state == .new ? .learning : .relearning
      next.reps = 0
    } else {
      switch state.reps {
      case 0: next.intervalDays = 1
      case 1: next.intervalDays = 6
      default: next.intervalDays = (state.intervalDays * state.easeFactor).rounded()
      }
      next.state = .review
    }
    next.easeFactor = SM2.nextEase(state.easeFactor, quality: q)
    next.lastReview = now
    next.due = now.addingTimeInterval(next.intervalDays * 86_400)
    return next
  }
}

/// A mined flashcard.
public struct Flashcard: Hashable, Codable, Identifiable, Sendable {
  public var id: Int64
  public var expression: String
  public var reading: String
  public var meaning: String
  public var sentence: String
  public var sentenceTranslation: String
  public var pitch: [Int]
  public var partsOfSpeech: String
  public var sourceTitle: String
  /// Media snippet range in the source video (ms) and its exported audio clip file name.
  public var mediaStartMs: Int?
  public var mediaEndMs: Int?
  public var audioFile: String?
  public var imageFile: String?
  public var tags: [String]
  public var createdAt: Date
  public var scheduling: SchedulingState

  public init(
    id: Int64 = 0, expression: String, reading: String, meaning: String, sentence: String = "",
    sentenceTranslation: String = "", pitch: [Int] = [], partsOfSpeech: String = "",
    sourceTitle: String = "",
    mediaStartMs: Int? = nil, mediaEndMs: Int? = nil, audioFile: String? = nil,
    imageFile: String? = nil,
    tags: [String] = ["kotori"], createdAt: Date = Date()
  ) {
    self.id = id
    self.expression = expression
    self.reading = reading
    self.meaning = meaning
    self.sentence = sentence
    self.sentenceTranslation = sentenceTranslation
    self.pitch = pitch
    self.partsOfSpeech = partsOfSpeech
    self.sourceTitle = sourceTitle
    self.mediaStartMs = mediaStartMs
    self.mediaEndMs = mediaEndMs
    self.audioFile = audioFile
    self.imageFile = imageFile
    self.tags = tags
    self.createdAt = createdAt
    self.scheduling = SchedulingState(due: createdAt)
  }

  /// Furigana for the card front.
  public var ruby: [RubySegment] { Furigana.align(surface: expression, reading: reading) }
}

/// Applies the selected scheduler.
public struct Scheduler: Sendable {
  public var kind: SchedulerKind
  public var fsrs: FSRS
  public var sm2: SM2

  public init(kind: SchedulerKind = .fsrs, fsrs: FSRS = FSRS(), sm2: SM2 = SM2()) {
    self.kind = kind
    self.fsrs = fsrs
    self.sm2 = sm2
  }

  public func review(_ state: SchedulingState, rating: ReviewRating, now: Date = Date())
    -> SchedulingState
  {
    switch kind {
    case .fsrs: return fsrs.review(state, rating: rating, now: now)
    case .sm2: return sm2.review(state, rating: rating, now: now)
    }
  }

  /// Human-readable interval preview for each button (e.g. `10m`, `3d`).
  public func previews(_ state: SchedulingState, now: Date = Date()) -> [ReviewRating: String] {
    var out: [ReviewRating: String] = [:]
    for r in ReviewRating.allCases {
      out[r] = Scheduler.format(review(state, rating: r, now: now).due.timeIntervalSince(now))
    }
    return out
  }

  public static func format(_ seconds: TimeInterval) -> String {
    let s = max(0, seconds)
    if s < 3600 { return "\(max(1, Int((s / 60).rounded())))m" }
    if s < 86_400 { return "\(Int((s / 3600).rounded()))h" }
    let days = s / 86_400
    if days < 30 { return "\(Int(days.rounded()))d" }
    if days < 365 { return String(format: "%.1fmo", days / 30) }
    return String(format: "%.1fy", days / 365)
  }
}
