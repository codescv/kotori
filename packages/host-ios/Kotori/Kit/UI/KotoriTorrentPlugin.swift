import AVFoundation
import CryptoKit
import Foundation
import UIKit

/// Japanese TTS for `KotoriTorrent.speakText`: `AVSpeechSynthesizer` (`ja-JP`) first, falling
/// back to cached Google Translate TTS MP3s (`Caches/tts_cache/<sha256>.mp3`) via `AVAudioPlayer`.
/// Resolves `{ ok, engine }` once playback starts, `{ ok: false, reason: "superseded" }` when a
/// newer request or `stopSpeech` wins (same contract as the Android plugin).
@MainActor
public final class KotoriSpeechEngine: NSObject, AVSpeechSynthesizerDelegate, AVAudioPlayerDelegate
{
  public typealias Completion = ([String: Any]) -> Void
  public static let maxTextChars = 600
  public static let onlineURL =
    "https://translate.googleapis.com/translate_tts?ie=UTF-8&client=tw-ob&tl="

  private let synthesizer = AVSpeechSynthesizer()
  private var player: AVAudioPlayer?
  private var pending: Completion?
  private var token = 0
  private let session: URLSession
  /// Utterance → request token, so a late `didStart` never resolves a newer request.
  private var utteranceTokens: [ObjectIdentifier: Int] = [:]
  private var startTimeout: DispatchWorkItem?
  /// How long the system synthesizer may take to start before falling back to online audio.
  static let systemStartTimeout: TimeInterval = 1.5

  public init(session: URLSession = .shared) {
    self.session = session
    super.init()
    synthesizer.delegate = self
  }

  nonisolated public static func bestVoice(_ lang: String) -> AVSpeechSynthesisVoice? {
    let lower = lang.lowercased()
    let isJapanese = lower == "ja" || lower.hasPrefix("ja-") || lower.hasPrefix("ja_")
    let code = isJapanese ? "ja-JP" : lang.replacingOccurrences(of: "_", with: "-")
    let voices = AVSpeechSynthesisVoice.speechVoices().filter {
      $0.language.caseInsensitiveCompare(code) == .orderedSame
    }
    return voices.max(by: { $0.quality.rawValue < $1.quality.rawValue })
      ?? AVSpeechSynthesisVoice(language: code)
  }

  /// Web Speech rate (1 = normal, 0.25…4) → `AVSpeechUtterance.rate`.
  nonisolated public static func utteranceRate(_ rate: Double) -> Float {
    let r = max(0.25, min(4, rate.isFinite ? rate : 1))
    let value = Double(AVSpeechUtteranceDefaultSpeechRate) * (r <= 1 ? r : 1 + (r - 1) * 0.5)
    return Float(
      max(
        Double(AVSpeechUtteranceMinimumSpeechRate),
        min(Double(AVSpeechUtteranceMaximumSpeechRate), value)))
  }

  /// SHA-256 cache file name for an online TTS request.
  nonisolated public static func cacheKey(text: String, lang: String, rate: Double) -> String {
    let digest = SHA256.hash(data: Data("\(lang)|\(String(format: "%.2f", rate))|\(text)".utf8))
    return digest.map { String(format: "%02x", $0) }.joined() + ".mp3"
  }

  public func speak(
    text rawText: String, lang rawLang: String?, rate: Double?, completion: @escaping Completion
  ) {
    let text = String(
      rawText.trimmingCharacters(in: .whitespacesAndNewlines).prefix(
        KotoriSpeechEngine.maxTextChars))
    let lang =
      (rawLang?.trimmingCharacters(in: .whitespaces)).flatMap { $0.isEmpty ? nil : $0 } ?? "ja-JP"
    let rate = rate ?? 1
    supersede()
    token += 1
    let mine = token
    configureAudioSession()
    if let voice = KotoriSpeechEngine.bestVoice(lang) {
      pending = completion
      let utterance = AVSpeechUtterance(string: text)
      utterance.voice = voice
      utterance.rate = KotoriSpeechEngine.utteranceRate(rate)
      let id = ObjectIdentifier(utterance)
      utteranceTokens[id] = mine
      synthesizer.speak(utterance)
      // Like Android's onError path: if the system engine never starts (voice asset missing,
      // audio session refused), fall back to online audio instead of hanging.
      let work = DispatchWorkItem { [weak self] in
        guard let self, mine == self.token, self.utteranceTokens.removeValue(forKey: id) != nil,
          let completion = self.pending
        else { return }
        self.pending = nil
        self.synthesizer.stopSpeaking(at: .immediate)
        self.speakOnline(text: text, lang: lang, rate: rate, token: mine, completion: completion)
      }
      startTimeout = work
      DispatchQueue.main.asyncAfter(
        deadline: .now() + KotoriSpeechEngine.systemStartTimeout, execute: work)
      return
    }
    speakOnline(text: text, lang: lang, rate: rate, token: mine, completion: completion)
  }

  public func stop() {
    token += 1
    supersede()
  }

  private func supersede() {
    startTimeout?.cancel()
    startTimeout = nil
    utteranceTokens.removeAll()
    if synthesizer.isSpeaking || synthesizer.isPaused { synthesizer.stopSpeaking(at: .immediate) }
    player?.stop()
    player = nil
    if let pending {
      self.pending = nil
      pending(["ok": false, "reason": "superseded"])
    }
  }

  private func configureAudioSession() {
    try? AVAudioSession.sharedInstance().setCategory(
      .playback, mode: .spokenAudio, options: [.duckOthers])
    try? AVAudioSession.sharedInstance().setActive(true)
  }

  private func speakOnline(
    text: String, lang: String, rate: Double, token mine: Int, completion: @escaping Completion
  ) {
    let tl = lang.split(whereSeparator: { $0 == "-" || $0 == "_" }).first.map(String.init) ?? "ja"
    let caches =
      (try? FileManager.default.url(
        for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
      ?? FileManager.default.temporaryDirectory
    let dir = caches.appendingPathComponent("tts_cache", isDirectory: true)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let file = dir.appendingPathComponent(
      KotoriSpeechEngine.cacheKey(text: text, lang: tl, rate: rate))
    pending = completion
    if FileManager.default.fileExists(atPath: file.path) {
      play(file, rate: rate, token: mine)
      return
    }
    let query =
      String(text.prefix(200)).addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
    guard let url = URL(string: KotoriSpeechEngine.onlineURL + tl + "&q=" + query) else {
      finish(["ok": false, "reason": "synthesis-unavailable"], token: mine)
      return
    }
    var request = URLRequest(url: url)
    request.setValue(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)", forHTTPHeaderField: "User-Agent")
    session.dataTask(with: request) { [weak self] data, response, _ in
      let ok = (response as? HTTPURLResponse)?.statusCode == 200 && (data?.count ?? 0) > 0
      if ok, let data { try? data.write(to: file, options: .atomic) }
      DispatchQueue.main.async {
        guard let self else { return }
        guard ok else {
          self.finish(["ok": false, "reason": "synthesis-unavailable"], token: mine)
          return
        }
        self.play(file, rate: rate, token: mine)
      }
    }.resume()
  }

  private func play(_ file: URL, rate: Double, token mine: Int) {
    guard mine == token else { return }
    do {
      let p = try AVAudioPlayer(contentsOf: file)
      p.enableRate = true
      p.rate = Float(max(0.5, min(2, rate)))
      p.delegate = self
      p.prepareToPlay()
      player = p
      guard p.play() else { throw CapacitorPluginError("playback failed") }
      finish(["ok": true, "engine": "online"], token: mine)
    } catch {
      try? FileManager.default.removeItem(at: file)
      finish(["ok": false, "reason": "synthesis-failed"], token: mine)
    }
  }

  private func finish(_ result: [String: Any], token mine: Int) {
    guard mine == token, let pending else { return }
    self.pending = nil
    pending(result)
  }

  nonisolated public func speechSynthesizer(
    _ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance
  ) {
    let id = ObjectIdentifier(utterance)
    Task { @MainActor in
      guard let mine = self.utteranceTokens.removeValue(forKey: id) else { return }
      self.startTimeout?.cancel()
      self.startTimeout = nil
      self.finish(["ok": true, "engine": "system"], token: mine)
    }
  }

  nonisolated public func speechSynthesizer(
    _ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance
  ) {}

  nonisolated public func audioPlayerDidFinishPlaying(
    _ player: AVAudioPlayer, successfully flag: Bool
  ) {}
}

/// Edge-to-edge / immersive / orientation control implemented by the hosting view controller.
@MainActor
public protocol KotoriScreenController: AnyObject {
  func setImmersive(_ immersive: Bool, orientation: String)
}

/// `KotoriTorrent`: the Kotori-specific native plugin (BitTorrent engine, TTS, immersive mode,
/// app icon, external links, feedback email). Method names / payloads match
/// `KotoriTorrentPlugin.java` so `@kotori/host-android` and `@kotori/ui` run unchanged.
@MainActor
public final class KotoriTorrentPlugin: CapacitorPlugin {
  public static let appIconKey = "kotori.appIcon"
  public let engine: BitTorrentEngine
  public let speech: KotoriSpeechEngine
  public let filesystem: CapacitorFilesystem?
  public weak var screen: KotoriScreenController?
  /// Feedback presenter (tests inject an isolated instance with mock hooks).
  public var feedbackPresenter: VibeFeedbackPresenter = .shared
  /// Diagnostic log ring buffer (tests inject an isolated instance).
  public var diagnosticLog: VibeDiagnosticLog = .shared
  /// Whether `sendFeedbackEmail` collects process `OSLogStore` lines (tests may toggle off).
  public var includeSystemOSLog: Bool = true
  private let defaults: UserDefaults
  private var isSendingFeedback = false

  public init(
    engine: BitTorrentEngine? = nil,
    speech: KotoriSpeechEngine = KotoriSpeechEngine(),
    defaults: UserDefaults = .standard,
    filesystem: CapacitorFilesystem? = nil
  ) {
    self.filesystem = filesystem
    self.engine = engine ?? BitTorrentEngine(allowedRoot: filesystem?.dataRoot.path)
    self.speech = speech
    self.defaults = defaults
    super.init(pluginId: "KotoriTorrent")
  }

  public override var promiseMethods: [String] {
    [
      "startTorrent", "pauseTorrent", "cancelTorrent", "selectFiles", "speakText", "stopSpeech",
      "setImmersive",
      "setAppIcon", "setUiLocale", "openExternal", "sendFeedbackEmail",
    ]
  }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "startTorrent": startTorrent(call)
    case "pauseTorrent":
      if let taskId = call.string("taskId") {
        diagnosticLog.log("TORRENT", "pause taskId=\(taskId)")
        engine.pause(taskId: taskId)
      }
      call.resolve()
    case "cancelTorrent":
      if let taskId = call.string("taskId") {
        diagnosticLog.log("TORRENT", "cancel taskId=\(taskId)")
        engine.cancel(taskId: taskId, deleteFiles: call.bool("deleteFiles") ?? true)
      }
      call.resolve()
    case "selectFiles":
      guard let taskId = call.string("taskId") else { return call.reject("taskId is required") }
      let indexes = KotoriTorrentPlugin.indexSet(call.options["fileIndexes"]) ?? []
      do {
        call.resolve(try engine.selectFiles(taskId: taskId, fileIndexes: indexes))
      } catch {
        diagnosticLog.log("TORRENT", "selectFiles failed taskId=\(taskId)")
        call.reject("Torrent session not active: \(taskId)")
      }
    case "speakText":
      let text = (call.string("text") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      guard !text.isEmpty else { return call.reject("text is required") }
      let log = diagnosticLog
      speech.speak(text: text, lang: call.string("lang"), rate: call.double("rate")) { res in
        if (res["ok"] as? Bool) == false, (res["reason"] as? String) != "superseded" {
          log.log("TTS", "speakText failed reason=\(res["reason"] ?? "unknown")")
        }
        call.resolve(res)
      }
    case "stopSpeech":
      speech.stop()
      call.resolve()
    case "setImmersive":
      screen?.setImmersive(
        call.bool("immersive") ?? false, orientation: call.string("orientation") ?? "keep")
      call.resolve()
    case "setAppIcon":
      guard let iconId = call.string("iconId"), !iconId.isEmpty else {
        return call.reject("iconId is required")
      }
      let changed = defaults.string(forKey: KotoriTorrentPlugin.appIconKey) != iconId
      defaults.set(iconId, forKey: KotoriTorrentPlugin.appIconKey)
      call.resolve(["iconId": iconId, "changed": changed])
    case "setUiLocale":
      let rawLocale = (call.string("locale") ?? "system").trimmingCharacters(
        in: .whitespacesAndNewlines)
      let setting = rawLocale.isEmpty ? "system" : rawLocale
      defaults.set(setting, forKey: CapacitorBridge.uiLocaleDefaultsKey)
      bridge?.uiLocaleSetting = setting
      let resolved = CapacitorBridge.resolveAlertLocale(setting: setting)
      call.resolve(["locale": setting, "resolvedLocale": resolved])
    case "openExternal": openExternal(call)
    case "sendFeedbackEmail": sendFeedbackEmail(call)
    default: call.unimplemented()
    }
  }

  static func indexSet(_ raw: Any?) -> Set<Int>? {
    guard let list = raw as? [Any] else { return nil }
    return Set(list.compactMap { ($0 as? NSNumber)?.intValue })
  }

  private func startTorrent(_ call: CapacitorPluginCall) {
    guard let taskId = call.string("taskId"), !taskId.isEmpty else {
      return call.reject("taskId is required")
    }
    guard let rawTargetDir = call.string("targetDir"), !rawTargetDir.isEmpty else {
      return call.reject("targetDir is required")
    }
    guard
      let allowedDataRoot = filesystem?.dataRoot
        ?? engine.allowedRoot.map({ URL(fileURLWithPath: $0) })
    else {
      return call.reject("Torrent storage root is not configured")
    }
    guard !CapacitorFilesystem.hasUnsafePathSyntax(rawTargetDir),
      let localTargetDir = CapacitorPath.localPath(rawTargetDir, dataRoot: allowedDataRoot),
      let safeTargetDir = CapacitorFilesystem.resolveStrictChildDirectory(
        localTargetDir, under: allowedDataRoot)
    else {
      return call.reject("targetDir must be a subdirectory inside Kotori data root")
    }
    let request = BitTorrentEngine.StartRequest(
      taskId: taskId,
      infoHash: call.string("infoHash") ?? "",
      magnet: call.string("magnet").flatMap { $0.isEmpty ? nil : $0 },
      torrentUrl: call.string("torrentUrl").flatMap { $0.isEmpty ? nil : $0 },
      targetDir: safeTargetDir,
      maxPeers: call.int("maxPeers") ?? 30,
      fileIndexes: KotoriTorrentPlugin.indexSet(call.options["fileIndexes"]))
    diagnosticLog.log("TORRENT", "start taskId=\(taskId)")
    engine.start(request) { [weak self] event in
      self?.notifyListeners("torrentProgress", data: event)
    }
    call.resolve()
  }

  private func openExternal(_ call: CapacitorPluginCall) {
    guard let raw = call.string("url"), !raw.isEmpty,
      let url = URL(string: raw)
        ?? raw.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed).flatMap(
          URL.init(string:))
    else { return call.reject("url is required") }
    UIApplication.shared.open(url, options: [:]) { ok in
      if ok { call.resolve() } else { call.reject("No installed app can handle link: \(raw)") }
    }
  }

  /// Agent feedback email with optional screenshot and/or recent 10-minute diagnostic logs
  /// delivered through `VibeFeedbackPresenter` (Apple Mail, Gmail-friendly Share Sheet, or
  /// `googlegmail://` → `mailto:`).
  private func sendFeedbackEmail(_ call: CapacitorPluginCall) {
    let email = VibeFeedbackPresenter.normalizeEmail(call.string("email") ?? "")
    let subject = call.string("subject") ?? ""
    let body = call.string("body") ?? ""
    let includeLogs = call.bool("includeLogs") ?? false
    let webLogText = call.string("webLogText")

    var imageAttachment: VibeFeedbackAttachment?
    if let rawBase64 = call.string("base64")?.trimmingCharacters(in: .whitespacesAndNewlines),
      !rawBase64.isEmpty
    {
      let decoded: Data
      do {
        decoded = try CapacitorFilesystem.decodeBase64(rawBase64)
      } catch {
        call.reject("Invalid feedback attachment: \(error)")
        return
      }
      guard decoded.count <= 10 * 1024 * 1024 else {
        return call.reject("Attachment exceeds 10 MB")
      }
      let mime = call.string("mimeType") ?? "image/png"
      let safeName = FilePickerPlugin.safeName(call.string("fileName") ?? "feedback.png")
      imageAttachment = VibeFeedbackAttachment(data: decoded, mimeType: mime, fileName: safeName)
    }

    guard !isSendingFeedback else {
      call.reject("Feedback composer is already open", code: "busy")
      return
    }
    isSendingFeedback = true

    let presenter = feedbackPresenter
    let log = diagnosticLog
    let includeOSLog = includeSystemOSLog
    let info = AppPlugin.info()
    let appVersion = (info["version"] as? String) ?? AppPlugin.fallbackVersion
    let appBuild = (info["build"] as? String) ?? AppPlugin.fallbackBuild

    Task { @MainActor [weak self] in
      defer { self?.isSendingFeedback = false }
      var attachments: [VibeFeedbackAttachment] = []
      if let imageAttachment {
        attachments.append(imageAttachment)
      }
      if includeLogs {
        var extraSections: [VibeDiagnosticExtraSection] = []
        if let webLogText, !webLogText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          let cappedWebLog = VibeDiagnosticLog.truncateNewestPreserving(
            webLogText, maxBytes: 64 * 1024)
          extraSections.append(
            VibeDiagnosticExtraSection(
              title: "WEB / JS RING BUFFER — last 10m",
              content: cappedWebLog
            ))
        }
        let context = VibeDiagnosticExportContext(
          appName: "Kotori",
          appSlug: "kotori",
          projectAlias: "kotori",
          appVersion: appVersion,
          appBuild: appBuild,
          subject: subject,
          userDescription: body,
          extraSections: extraSections
        )
        let logText = await log.exportRecentLogAsync(
          context: context,
          includeOSLog: includeOSLog
        )
        let logFileName = VibeDiagnosticLog.makeLogFileName(appSlug: "kotori")
        attachments.append(
          VibeFeedbackAttachment(
            data: Data(logText.utf8),
            mimeType: "text/plain",
            fileName: logFileName
          ))
      }

      let payload = VibeFeedbackPayload(
        recipient: email,
        projectAlias: "kotori",
        subject: subject,
        body: body,
        attachments: attachments
      )
      let rootVC = self?.bridge?.presentingViewController()
      let result = await presenter.present(payload, from: rootVC)
      log.log("FEEDBACK", "dispatch result=\(result) attachments=\(attachments.count)")

      switch result {
      case .mailSent, .mailSavedDraft:
        call.resolve(["ok": true, "mode": "email"])
      case .mailCancelled:
        call.resolve(["ok": false, "mode": "cancelled"])
      case .mailFailed(let msg):
        call.reject(msg ?? "Failed to send feedback email")
      case .sharedViaActivitySheet(let copiedRecipient):
        call.resolve(["ok": true, "mode": "share", "copiedRecipient": copiedRecipient])
      case .openedGmailCompose, .openedMailto:
        call.resolve(["ok": true, "mode": "mailto"])
      case .noEmailAppAvailable:
        call.reject("No email app available")
      case .invalidRecipient:
        call.reject("Invalid email")
      }
    }
  }

  public static func mailtoURL(email: String, subject: String, body: String) -> URL? {
    var components = URLComponents()
    components.scheme = "mailto"
    components.path = email
    components.queryItems = [
      URLQueryItem(name: "subject", value: subject), URLQueryItem(name: "body", value: body),
    ]
    return components.url
  }
}
