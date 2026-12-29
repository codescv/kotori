import AVFoundation
import Foundation
import SwiftUI

/// Playback + subtitle state for the anime immersion player.
@MainActor
public final class PlayerViewModel: ObservableObject {
  nonisolated(unsafe) public let player = AVPlayer()
  private let tokenizer: JapaneseTokenizer

  @Published public private(set) var videoURL: URL?
  @Published public private(set) var title = ""
  @Published public private(set) var currentMs = 0
  @Published public private(set) var durationMs = 0
  @Published public private(set) var isPlaying = false
  @Published public private(set) var primary: SubtitleTimeline?
  @Published public private(set) var secondary: SubtitleTimeline?
  @Published public private(set) var primaryName = ""
  @Published public private(set) var secondaryName = ""
  @Published public private(set) var activeCue: SubtitleCue?
  @Published public private(set) var activeSecondary: SubtitleCue?
  @Published public private(set) var activeTokens: [Token] = []
  @Published public var showSecondary = true
  @Published public var autoPause = false
  @Published public var repeatCue: SubtitleCue?
  @Published public var playbackRate: Float = 1.0 {
    didSet { if isPlaying { player.rate = playbackRate } }
  }
  @Published public var offsetMs = 0 {
    didSet {
      primary?.offsetMs = offsetMs
      refreshActive(force: true)
    }
  }
  @Published public var secondaryOffsetMs = 0 {
    didSet {
      secondary?.offsetMs = secondaryOffsetMs
      refreshActive(force: true)
    }
  }
  @Published public var errorMessage: String?

  nonisolated(unsafe) private var timeObserver: Any?
  private var lastTickMs = 0
  private var tokenTask: Task<Void, Never>?
  nonisolated(unsafe) private var scopedURLs: [URL] = []

  public init(tokenizer: JapaneseTokenizer) {
    self.tokenizer = tokenizer
    let interval = CMTime(value: 1, timescale: 20)
    timeObserver = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) {
      [weak self] time in
      MainActor.assumeIsolated {
        self?.tick(Int((time.seconds.isFinite ? time.seconds : 0) * 1000))
      }
    }
  }

  deinit {
    if let o = timeObserver { player.removeTimeObserver(o) }
    for u in scopedURLs { u.stopAccessingSecurityScopedResource() }
  }

  // MARK: - Loading

  /// Loads a local file (security-scoped) or LAN/HTTP URL.
  public func loadVideo(_ url: URL) {
    if url.isFileURL, url.startAccessingSecurityScopedResource() { scopedURLs.append(url) }
    let item = AVPlayerItem(url: url)
    player.replaceCurrentItem(with: item)
    videoURL = url
    title = url.deletingPathExtension().lastPathComponent
    currentMs = 0
    durationMs = 0
    try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
    Task { @MainActor [weak self] in
      if let d = try? await item.asset.load(.duration), d.seconds.isFinite {
        self?.durationMs = Int(d.seconds * 1000)
      }
    }
    autoLoadSidecarSubtitles(for: url)
  }

  /// Finds `video.ja.srt` / `video.ass` / `video.en.vtt` next to a local video.
  private func autoLoadSidecarSubtitles(for url: URL) {
    guard url.isFileURL else { return }
    let dir = url.deletingLastPathComponent()
    let base = url.deletingPathExtension().lastPathComponent
    guard
      let files = try? FileManager.default.contentsOfDirectory(
        at: dir, includingPropertiesForKeys: nil)
    else { return }
    let subs = files.filter {
      SubtitleFormat(fileName: $0.lastPathComponent) != nil && $0.lastPathComponent.hasPrefix(base)
    }
    let japanese =
      subs.first { $0.lastPathComponent.contains(".ja") || $0.lastPathComponent.contains(".jp") }
      ?? subs.first
    if let j = japanese, primary == nil { loadSubtitle(j, secondary: false) }
    if let other = subs.first(where: { $0 != japanese }), secondary == nil {
      loadSubtitle(other, secondary: true)
    }
  }

  public func loadSubtitle(_ url: URL, secondary isSecondary: Bool) {
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    do {
      let data = try Data(contentsOf: url)
      loadSubtitle(data: data, name: url.lastPathComponent, secondary: isSecondary)
    } catch {
      errorMessage = "Could not read subtitle: \(error.localizedDescription)"
    }
  }

  public func loadSubtitle(data: Data, name: String, secondary isSecondary: Bool) {
    var track = SubtitleParser.parse(data: data, fileName: name)
    if track.format == .ass { track.cues = SubtitleParser.mergePerCharacterCues(track.cues) }
    guard !track.cues.isEmpty else {
      errorMessage = "No subtitle lines found in \(name)"
      return
    }
    // If the user loaded the translation first, swap so Japanese is primary.
    if isSecondary {
      secondary = SubtitleTimeline(track: track, offsetMs: secondaryOffsetMs)
      secondaryName = name
    } else {
      primary = SubtitleTimeline(track: track, offsetMs: offsetMs)
      primaryName = name
    }
    if let p = primary, let s = secondary, !p.cues.isEmpty,
      !SubtitleTrack(format: .srt, cues: p.cues).looksJapanese,
      SubtitleTrack(format: .srt, cues: s.cues).looksJapanese
    {
      swap(&primary, &secondary)
      swap(&primaryName, &secondaryName)
      // Each slot keeps its own sync offset, independent of which file landed in it.
      primary?.offsetMs = offsetMs
      secondary?.offsetMs = secondaryOffsetMs
    }
    refreshActive(force: true)
  }

  /// Downloads a subtitle from a LAN/HTTP URL.
  public func loadRemoteSubtitle(_ url: URL, secondary isSecondary: Bool) async {
    do {
      let (data, _) = try await URLSession.shared.data(from: url)
      loadSubtitle(data: data, name: url.lastPathComponent, secondary: isSecondary)
    } catch {
      errorMessage = "Download failed: \(error.localizedDescription)"
    }
  }

  // MARK: - Transport

  public func togglePlay() {
    if isPlaying { pause() } else { play() }
  }

  public func play() {
    player.playImmediately(atRate: playbackRate)
    isPlaying = true
  }

  public func pause() {
    player.pause()
    isPlaying = false
  }

  public func seek(toMs ms: Int, thenPlay: Bool? = nil) {
    let target = max(0, ms)
    lastTickMs = target
    currentMs = target
    player.seek(
      to: CMTime(value: CMTimeValue(target), timescale: 1000), toleranceBefore: .zero,
      toleranceAfter: .zero)
    refreshActive(force: true)
    if let p = thenPlay { p ? play() : pause() }
  }

  public func skip(seconds: Double) {
    seek(toMs: currentMs + Int(seconds * 1000))
  }

  public func previousLine() {
    guard let tl = primary, let cue = tl.previousCue(before: currentMs) else { return }
    if repeatCue != nil { repeatCue = cue }
    seek(toMs: tl.seekTime(for: cue))
  }

  public func nextLine() {
    guard let tl = primary, let cue = tl.nextCue(after: currentMs) else { return }
    if repeatCue != nil { repeatCue = cue }
    seek(toMs: tl.seekTime(for: cue))
  }

  /// Replays the current (or last) line once; long-press toggles looping.
  public func replayLine() {
    guard let tl = primary, let cue = activeCue ?? tl.lastStartedCue(at: currentMs) else { return }
    seek(toMs: tl.seekTime(for: cue), thenPlay: true)
  }

  public func toggleRepeat() {
    if repeatCue != nil {
      repeatCue = nil
    } else if let tl = primary, let cue = activeCue ?? tl.lastStartedCue(at: currentMs) {
      repeatCue = cue
      seek(toMs: tl.seekTime(for: cue), thenPlay: true)
    }
  }

  // MARK: - Clock

  private func tick(_ ms: Int) {
    let previous = lastTickMs
    lastTickMs = ms
    currentMs = ms
    if let tl = primary {
      if let loop = repeatCue, ms >= tl.displayEnd(loop) {
        seek(toMs: tl.seekTime(for: loop))
        return
      }
      if autoPause, isPlaying, repeatCue == nil,
        tl.autoPauseCue(previousMs: previous, currentMs: ms) != nil
      {
        pause()
      }
    }
    if isPlaying && player.rate == 0 && player.currentItem?.status == .readyToPlay {
      // Reached the end or stalled.
      if durationMs > 0 && ms >= durationMs - 100 { isPlaying = false }
    }
    refreshActive(force: false)
  }

  private func refreshActive(force: Bool) {
    let cue = primary?.cue(at: currentMs)
    if force || cue?.index != activeCue?.index || cue?.startMs != activeCue?.startMs {
      activeCue = cue
      retokenize(cue)
    }
    if let s = secondary {
      if let c = cue {
        var shifted = c
        shifted.startMs += offsetMs
        shifted.endMs += offsetMs
        activeSecondary = SubtitleTimeline.pairedCue(for: shifted, in: s) ?? s.cue(at: currentMs)
      } else {
        activeSecondary = s.cue(at: currentMs)
      }
    } else {
      activeSecondary = nil
    }
  }

  private func retokenize(_ cue: SubtitleCue?) {
    tokenTask?.cancel()
    guard let cue = cue else {
      activeTokens = []
      return
    }
    let text = cue.text
    let tokenizer = self.tokenizer
    // Show plain text immediately, then refine with dictionary-aware tokens.
    activeTokens = [Token(surface: text, start: 0, reading: "")]
    tokenTask = Task { @MainActor [weak self] in
      let tokens = await Task.detached(priority: .userInitiated) { tokenizer.tokenize(text) }.value
      guard !Task.isCancelled, self?.activeCue?.text == text else { return }
      self?.activeTokens = tokens
    }
  }

  /// Context for a tapped token in the active line.
  public func lookupContext(for token: Token) -> LookupContext? {
    guard let cue = activeCue, let tl = primary else { return nil }
    let idx = tl.cues.firstIndex(where: { $0.index == cue.index && $0.startMs == cue.startMs }) ?? 0
    let neighbors = tl.cues[max(0, idx - 2)..<min(tl.cues.count, idx + 3)].map(\.text)
    return LookupContext(
      sentence: cue.text.replacingOccurrences(of: "\n", with: ""),
      offset: offsetIgnoringNewlines(cue.text, token.start),
      translation: activeSecondary?.text ?? "",
      source: title, mediaStartMs: tl.displayStart(cue), mediaEndMs: tl.displayEnd(cue),
      neighbors: Array(neighbors))
  }

  private func offsetIgnoringNewlines(_ text: String, _ offset: Int) -> Int {
    return Array(text).prefix(offset).filter { $0 != "\n" }.count
  }

  /// Exports `[startMs, endMs]` of the current video as an `.m4a` clip into `directory`.
  public func exportAudioClip(startMs: Int, endMs: Int, to directory: URL) async -> String? {
    guard let url = videoURL, url.isFileURL else { return nil }
    let asset = AVURLAsset(url: url)
    guard let session = AVAssetExportSession(asset: asset, presetName: AVAssetExportPresetAppleM4A)
    else { return nil }
    let name = "kotori_\(Int(Date().timeIntervalSince1970))_\(startMs).m4a"
    let out = directory.appendingPathComponent(name)
    let pad = 250
    session.timeRange = CMTimeRange(
      start: CMTime(value: CMTimeValue(max(0, startMs - pad)), timescale: 1000),
      end: CMTime(value: CMTimeValue(endMs + pad), timescale: 1000))
    if #available(iOS 18.0, *) {
      do {
        try await session.export(to: out, as: .m4a)
        return name
      } catch {
        return nil
      }
    }
    session.outputURL = out
    session.outputFileType = .m4a
    nonisolated(unsafe) let unsafeSession = session
    await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
      unsafeSession.exportAsynchronously { cont.resume() }
    }
    return unsafeSession.status == .completed ? name : nil
  }
}
