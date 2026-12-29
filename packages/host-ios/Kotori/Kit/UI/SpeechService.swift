import AVFoundation
import Foundation

/// Japanese text-to-speech via `AVSpeechSynthesizer` (`ja-JP`).
@MainActor
public final class SpeechService: NSObject, ObservableObject {
  private let synthesizer = AVSpeechSynthesizer()
  @Published public private(set) var isSpeaking = false

  public override init() {
    super.init()
  }

  /// The best installed Japanese voice (enhanced/premium preferred).
  public static func japaneseVoice() -> AVSpeechSynthesisVoice? {
    let voices = AVSpeechSynthesisVoice.speechVoices().filter { $0.language == "ja-JP" }
    return voices.max(by: { $0.quality.rawValue < $1.quality.rawValue })
      ?? AVSpeechSynthesisVoice(language: "ja-JP")
  }

  public func speak(_ text: String, rate: Double = 0.45) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    if synthesizer.isSpeaking { synthesizer.stopSpeaking(at: .immediate) }
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers, .mixWithOthers])
    let utterance = AVSpeechUtterance(string: trimmed)
    utterance.voice = SpeechService.japaneseVoice()
    utterance.rate = Float(
      max(
        Double(AVSpeechUtteranceMinimumSpeechRate),
        min(Double(AVSpeechUtteranceMaximumSpeechRate), rate)))
    isSpeaking = true
    synthesizer.speak(utterance)
    Task { @MainActor [weak self] in
      try? await Task.sleep(
        nanoseconds: UInt64(max(1, Double(trimmed.count) * 0.25) * 1_000_000_000))
      self?.isSpeaking = self?.synthesizer.isSpeaking ?? false
    }
  }

  public func stop() {
    synthesizer.stopSpeaking(at: .immediate)
    isSpeaking = false
  }
}

/// Plays mined sentence audio snippets (`.m4a` clips exported from the anime player).
@MainActor
public final class AudioClipPlayer: ObservableObject {
  private var player: AVAudioPlayer?
  @Published public private(set) var lastError: String?

  public init() {}

  /// Resolves a card's `audioFile` inside the media directory (rejecting path traversal).
  nonisolated public static func clipURL(_ fileName: String, in mediaDirectory: URL) -> URL? {
    let name = (fileName as NSString).lastPathComponent
    guard !name.isEmpty, name == fileName else { return nil }
    let url = mediaDirectory.appendingPathComponent(name)
    return FileManager.default.fileExists(atPath: url.path) ? url : nil
  }

  @discardableResult
  public func play(_ fileName: String, in mediaDirectory: URL) -> Bool {
    guard let url = AudioClipPlayer.clipURL(fileName, in: mediaDirectory) else {
      lastError = "Audio clip \(fileName) not found"
      return false
    }
    do {
      try AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio)
      let p = try AVAudioPlayer(contentsOf: url)
      p.prepareToPlay()
      p.play()
      player = p
      lastError = nil
      return true
    } catch {
      lastError = error.localizedDescription
      return false
    }
  }

  public func stop() {
    player?.stop()
  }
}
