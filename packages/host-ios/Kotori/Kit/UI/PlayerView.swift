import AVFoundation
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// `AVPlayerLayer`-backed video surface.
struct VideoSurface: UIViewRepresentable {
  let player: AVPlayer

  final class LayerView: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }
    var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
  }

  func makeUIView(context: Context) -> LayerView {
    let v = LayerView()
    v.playerLayer.player = player
    v.playerLayer.videoGravity = .resizeAspect
    v.backgroundColor = .black
    return v
  }

  func updateUIView(_ uiView: LayerView, context: Context) {
    uiView.playerLayer.player = player
  }
}

extension UTType {
  static let subtitleTypes: [UTType] = ["srt", "vtt", "ass", "ssa"].compactMap {
    UTType(filenameExtension: $0)
  }
}

/// Anime immersion player: AVPlayer + dual SRT/VTT/ASS subtitles, sync offset, Auto-Pause,
/// Repeat Line, prev/next line, searchable transcript and 1-tap word lookup → mine.
public struct PlayerView: View {
  @EnvironmentObject var env: KotoriEnvironment
  @StateObject private var vm: PlayerViewModel
  @State private var importTarget: ImportTarget?
  @State private var lookup: LookupContext?
  @State private var showTranscript = false
  @State private var showURLPrompt = false
  @State private var remoteURL = ""
  @Environment(\.horizontalSizeClass) private var hSize

  enum ImportTarget: Identifiable {
    case video, primarySub, secondarySub
    var id: Int { hashValue }
  }

  public init(tokenizer: JapaneseTokenizer) {
    _vm = StateObject(wrappedValue: PlayerViewModel(tokenizer: tokenizer))
  }

  public var body: some View {
    NavigationStack {
      HStack(spacing: 0) {
        VStack(spacing: 0) {
          videoArea
          controls
          if hSize != .regular { Spacer(minLength: 0) }
        }
        if hSize == .regular && showTranscript && vm.primary != nil {
          Divider()
          TranscriptView(vm: vm).frame(width: 340)
        }
      }
      .navigationTitle(vm.title.isEmpty ? "Watch" : vm.title)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar { toolbarContent }
      .fileImporter(
        isPresented: Binding(get: { importTarget != nil }, set: { if !$0 { importTarget = nil } }),
        allowedContentTypes: importTarget == .video
          ? [.movie, .video, .mpeg4Movie, .quickTimeMovie, .audiovisualContent]
          : UTType.subtitleTypes + [.plainText, .data]
      ) { result in
        guard case .success(let url) = result, let target = importTarget else { return }
        switch target {
        case .video: vm.loadVideo(url)
        case .primarySub: vm.loadSubtitle(url, secondary: false)
        case .secondarySub: vm.loadSubtitle(url, secondary: true)
        }
        importTarget = nil
      }
      .sheet(item: $lookup) { ctx in
        LookupView(context: ctx) { start, end in
          await vm.exportAudioClip(startMs: start, endMs: end, to: env.mediaURL)
        }
        .environmentObject(env)
        .presentationDetents([.medium, .large])
      }
      .sheet(
        isPresented: Binding(
          get: { showTranscript && hSize != .regular }, set: { showTranscript = $0 })
      ) {
        TranscriptView(vm: vm).presentationDetents([.medium, .large])
      }
      .alert("Open network video", isPresented: $showURLPrompt) {
        TextField("http://192.168.1.10:8080/ep01.mkv", text: $remoteURL)
          .textInputAutocapitalization(.never)
          .keyboardType(.URL)
        Button("Play") {
          if let u = URL(string: remoteURL.trimmingCharacters(in: .whitespaces)) { vm.loadVideo(u) }
        }
        Button("Load as subtitle") {
          if let u = URL(string: remoteURL.trimmingCharacters(in: .whitespaces)) {
            Task { await vm.loadRemoteSubtitle(u, secondary: vm.primary != nil) }
          }
        }
        Button("Cancel", role: .cancel) {}
      }
      .alert(
        "Player",
        isPresented: Binding(
          get: { vm.errorMessage != nil }, set: { if !$0 { vm.errorMessage = nil } })
      ) {
        Button("OK", role: .cancel) {}
      } message: {
        Text(vm.errorMessage ?? "")
      }
      .onAppear { vm.autoPause = env.settings.autoPause }
      .onChange(of: vm.autoPause) { _, v in env.settings.autoPause = v }
    }
  }

  @ToolbarContentBuilder
  private var toolbarContent: some ToolbarContent {
    ToolbarItem(placement: .topBarLeading) {
      Menu {
        Button {
          importTarget = .video
        } label: {
          Label("Open video…", systemImage: "film")
        }
        Button {
          showURLPrompt = true
        } label: {
          Label("Open LAN / URL…", systemImage: "network")
        }
        Divider()
        Button {
          importTarget = .primarySub
        } label: {
          Label("Japanese subtitles…", systemImage: "captions.bubble")
        }
        Button {
          importTarget = .secondarySub
        } label: {
          Label("Translation subtitles…", systemImage: "character.bubble")
        }
      } label: {
        Image(systemName: "folder")
      }
    }
    ToolbarItem(placement: .topBarTrailing) {
      Button {
        showTranscript.toggle()
      } label: {
        Image(systemName: "list.bullet.rectangle")
      }
      .disabled(vm.primary == nil)
      .accessibilityLabel("Transcript")
    }
  }

  private var videoArea: some View {
    ZStack(alignment: .bottom) {
      Color.black
      if vm.videoURL != nil {
        VideoSurface(player: vm.player)
          .onTapGesture { vm.togglePlay() }
      } else {
        VStack(spacing: 12) {
          Image(systemName: "play.rectangle").font(.system(size: 48)).foregroundStyle(
            KotoriTheme.sage)
          Text("Open a local or LAN video, then add Japanese (and translation) subtitles.")
            .multilineTextAlignment(.center).foregroundStyle(.white.opacity(0.8)).padding(
              .horizontal)
          Button("Open video") { importTarget = .video }.buttonStyle(.borderedProminent).tint(
            KotoriTheme.sage)
        }
      }
      subtitleOverlay
    }
    .aspectRatio(16 / 9, contentMode: .fit)
    .frame(maxWidth: .infinity)
  }

  private var subtitleOverlay: some View {
    VStack(spacing: 4) {
      if vm.activeCue != nil {
        InteractiveText(
          tokens: vm.activeTokens, fontSize: CGFloat(env.settings.subtitleFontSize),
          showFurigana: env.settings.showFurigana, color: .white
        ) { token in
          if env.settings.autoPauseOnLookup { vm.pause() }
          lookup = vm.lookupContext(for: token)
        }
        .shadow(color: .black, radius: 2)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(.black.opacity(0.45), in: RoundedRectangle(cornerRadius: 8))
      }
      if vm.showSecondary, let s = vm.activeSecondary {
        Text(s.text)
          .font(.system(size: CGFloat(env.settings.subtitleFontSize) * 0.7))
          .foregroundStyle(.yellow.opacity(0.95))
          .shadow(color: .black, radius: 2)
          .multilineTextAlignment(.center)
      }
    }
    .padding(.bottom, 8)
    .padding(.horizontal, 8)
  }

  private var controls: some View {
    VStack(spacing: 10) {
      if vm.durationMs > 0 {
        Slider(
          value: Binding(get: { Double(vm.currentMs) }, set: { vm.seek(toMs: Int($0)) }),
          in: 0...Double(max(vm.durationMs, 1))
        )
        .tint(KotoriTheme.sage)
        HStack {
          Text(Self.clock(vm.currentMs)).monospacedDigit()
          Spacer()
          Text(Self.clock(vm.durationMs)).monospacedDigit()
        }
        .font(.caption).foregroundStyle(.secondary)
      }
      HStack(spacing: 18) {
        Button {
          vm.previousLine()
        } label: {
          Image(systemName: "backward.end.fill")
        }
        .accessibilityLabel("Previous line")
        Button {
          vm.skip(seconds: -5)
        } label: {
          Image(systemName: "gobackward.5")
        }
        Button {
          vm.togglePlay()
        } label: {
          Image(systemName: vm.isPlaying ? "pause.circle.fill" : "play.circle.fill").font(
            .system(size: 44))
        }
        .accessibilityLabel(vm.isPlaying ? "Pause" : "Play")
        Button {
          vm.skip(seconds: 5)
        } label: {
          Image(systemName: "goforward.5")
        }
        Button {
          vm.nextLine()
        } label: {
          Image(systemName: "forward.end.fill")
        }
        .accessibilityLabel("Next line")
      }
      .font(.title2)
      .tint(KotoriTheme.sageDark)
      .disabled(vm.videoURL == nil)
      HStack(spacing: 10) {
        Button {
          vm.replayLine()
        } label: {
          Label("Repeat", systemImage: "repeat.1")
        }
        .buttonStyle(.bordered)
        .simultaneousGesture(LongPressGesture().onEnded { _ in vm.toggleRepeat() })
        .tint(vm.repeatCue != nil ? KotoriTheme.highlight : KotoriTheme.sage)
        Toggle(isOn: $vm.autoPause) { Label("Auto-Pause", systemImage: "pause.rectangle") }
          .toggleStyle(.button).tint(KotoriTheme.sage)
        Toggle(isOn: $vm.showSecondary) { Label("2nd", systemImage: "captions.bubble") }
          .toggleStyle(.button).tint(KotoriTheme.sage)
          .disabled(vm.secondary == nil)
        Menu {
          ForEach([0.5, 0.75, 0.9, 1.0, 1.25, 1.5], id: \.self) { r in
            Button("\(r, specifier: "%.2g")×") { vm.playbackRate = Float(r) }
          }
        } label: {
          Text("\(Double(vm.playbackRate), specifier: "%.2g")×").monospacedDigit()
        }
      }
      .font(.callout)
      .controlSize(.small)
      HStack {
        Text("Sync").font(.caption).foregroundStyle(.secondary)
        Button {
          vm.offsetMs -= 100
        } label: {
          Image(systemName: "minus.circle")
        }
        Text("\(vm.offsetMs >= 0 ? "+" : "")\(vm.offsetMs) ms").monospacedDigit().font(.callout)
          .frame(minWidth: 80)
          .onTapGesture(count: 2) { vm.offsetMs = 0 }
        Button {
          vm.offsetMs += 100
        } label: {
          Image(systemName: "plus.circle")
        }
        Spacer()
        if vm.repeatCue != nil {
          Label("Looping line", systemImage: "repeat").font(.caption).foregroundStyle(.orange)
        }
      }
      .padding(.horizontal)
      if !vm.primaryName.isEmpty {
        Text(
          "JA: \(vm.primaryName)" + (vm.secondaryName.isEmpty ? "" : " · 2nd: \(vm.secondaryName)")
        )
        .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
      }
    }
    .padding()
  }

  static func clock(_ ms: Int) -> String {
    let s = max(0, ms / 1000)
    return s >= 3600
      ? String(format: "%d:%02d:%02d", s / 3600, (s / 60) % 60, s % 60)
      : String(format: "%d:%02d", s / 60, s % 60)
  }
}

/// Searchable interactive transcript of the primary subtitle track.
struct TranscriptView: View {
  @ObservedObject var vm: PlayerViewModel
  @State private var query = ""

  var body: some View {
    NavigationStack {
      ScrollViewReader { proxy in
        List {
          ForEach(filtered, id: \.index) { cue in
            let isActive = vm.activeCue?.index == cue.index
            Button {
              if let tl = vm.primary { vm.seek(toMs: tl.seekTime(for: cue), thenPlay: true) }
            } label: {
              VStack(alignment: .leading, spacing: 2) {
                Text(PlayerView.clock(cue.startMs + vm.offsetMs)).font(.caption2).monospacedDigit()
                  .foregroundStyle(.secondary)
                Text(cue.text).foregroundStyle(.primary)
                if let s = vm.secondary, let pair = SubtitleTimeline.pairedCue(for: cue, in: s) {
                  Text(pair.text).font(.caption).foregroundStyle(.secondary)
                }
              }
            }
            .listRowBackground(isActive ? KotoriTheme.sage.opacity(0.25) : Color.clear)
            .id(cue.index)
          }
        }
        .listStyle(.plain)
        .searchable(text: $query, prompt: "Search transcript")
        .onChange(of: vm.activeCue?.index) { _, idx in
          if let i = idx, query.isEmpty { withAnimation { proxy.scrollTo(i, anchor: .center) } }
        }
      }
      .navigationTitle("Transcript")
      .navigationBarTitleDisplayMode(.inline)
    }
  }

  private var filtered: [SubtitleCue] {
    vm.primary?.search(query) ?? []
  }
}
