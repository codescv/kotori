import SwiftUI

/// Context passed to the lookup popup (the sentence the word was tapped in).
public struct LookupContext: Identifiable, Equatable {
  public let id = UUID()
  /// Full sentence / subtitle line.
  public let sentence: String
  /// Character offset of the tap within `sentence`.
  public let offset: Int
  public var translation: String = ""
  public var source: String = ""
  public var mediaStartMs: Int?
  public var mediaEndMs: Int?
  /// Surrounding lines (for AI context).
  public var neighbors: [String] = []

  public init(
    sentence: String, offset: Int, translation: String = "", source: String = "",
    mediaStartMs: Int? = nil,
    mediaEndMs: Int? = nil, neighbors: [String] = []
  ) {
    self.sentence = sentence
    self.offset = offset
    self.translation = translation
    self.source = source
    self.mediaStartMs = mediaStartMs
    self.mediaEndMs = mediaEndMs
    self.neighbors = neighbors
  }

  /// Text from the tap position onward (what the Yomitan-style scanner looks up).
  public var scanText: String { String(Array(sentence).dropFirst(offset)) }

  public static func == (a: LookupContext, b: LookupContext) -> Bool { a.id == b.id }
}

/// Yomitan-style lookup popup: headword furigana, reading, pitch accent graphs, glosses, kanji
/// breakdown, TTS, 1-tap Mine and AI grammar breakdown.
public struct LookupView: View {
  @EnvironmentObject var env: KotoriEnvironment
  public let context: LookupContext
  /// Optional hook to export an audio clip for the mined card (returns the media file name).
  public var audioClipProvider: (@MainActor (Int, Int) async -> String?)?
  @State private var results: [LookupResult] = []
  @State private var loading = true
  @State private var showAI = false
  @State private var minedIDs: Set<Int64> = []

  public init(
    context: LookupContext, audioClipProvider: (@MainActor (Int, Int) async -> String?)? = nil
  ) {
    self.context = context
    self.audioClipProvider = audioClipProvider
  }

  public var body: some View {
    NavigationStack {
      List {
        Section {
          sentenceHeader
        }
        if loading {
          ProgressView().frame(maxWidth: .infinity)
        } else if results.isEmpty {
          Text("No dictionary match for 「\(String(context.scanText.prefix(8)))」")
            .foregroundStyle(.secondary)
        }
        ForEach(results) { r in
          Section {
            entryView(r)
          }
        }
      }
      .listStyle(.insetGrouped)
      .navigationTitle(results.first?.surface ?? "Lookup")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button {
            showAI = true
          } label: {
            Label("AI Breakdown", systemImage: "sparkles")
          }
        }
      }
      .sheet(isPresented: $showAI) {
        AIBreakdownView(
          sentence: context.sentence, context: context.neighbors, focusIndex: context.offset
        )
        .environmentObject(env)
        .presentationDetents([.medium, .large])
      }
      .task(id: context.id) {
        loading = true
        results = await env.lookup(context.scanText)
        loading = false
      }
    }
  }

  private var sentenceHeader: some View {
    VStack(alignment: .leading, spacing: 6) {
      let chars = Array(context.sentence)
      let len = results.first?.matchedLength ?? 1
      let before = String(chars.prefix(context.offset))
      let hit = String(chars.dropFirst(context.offset).prefix(len))
      let after = String(chars.dropFirst(context.offset + len))
      (Text(before) + Text(hit).bold().foregroundColor(KotoriTheme.sageDark) + Text(after))
        .font(.body)
        .textSelection(.enabled)
      if !context.translation.isEmpty {
        Text(context.translation).font(.callout).foregroundStyle(.secondary)
      }
      HStack {
        Button {
          env.speech.speak(context.sentence, rate: env.settings.speechRate)
        } label: {
          Label("Speak sentence", systemImage: "speaker.wave.2")
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
      }
    }
  }

  @ViewBuilder
  private func entryView(_ r: LookupResult) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .bottom) {
        RubyText(r.headwordRuby, fontSize: 30, showFurigana: true, color: .primary)
        Spacer()
        Button {
          env.speech.speak(r.entry.reading, rate: env.settings.speechRate)
        } label: {
          Image(systemName: "speaker.wave.2.fill")
        }
        .buttonStyle(.borderless)
        .accessibilityLabel("Speak \(r.entry.expression)")
        Button {
          Task { await mine(r) }
        } label: {
          Image(
            systemName: minedIDs.contains(r.entry.id) ? "checkmark.circle.fill" : "plus.circle.fill"
          )
          .font(.title2)
          .foregroundStyle(KotoriTheme.sage)
        }
        .buttonStyle(.borderless)
        .accessibilityLabel("Mine sentence card")
      }
      HStack(spacing: 6) {
        Text(r.entry.reading).foregroundStyle(.secondary)
        if !r.reasons.isEmpty {
          Text("《" + r.reasons.joined(separator: " ← ") + "》")
            .font(.caption).foregroundStyle(.secondary)
        }
      }
      if !r.pitchPatterns.isEmpty {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 16) {
            ForEach(Array(r.pitchPatterns.enumerated()), id: \.offset) { _, p in
              PitchAccentView(pattern: p)
            }
          }
        }
      }
      HStack(spacing: 6) {
        ForEach(r.entry.partsOfSpeech.split(separator: " ").prefix(4).map(String.init), id: \.self)
        { tag in
          Text(tag).font(.caption2).padding(.horizontal, 6).padding(.vertical, 2)
            .background(KotoriTheme.sage.opacity(0.2), in: Capsule())
        }
        if let f = r.frequency {
          Text("★\(f)").font(.caption2).foregroundStyle(.orange)
        }
        Spacer()
        Text(r.entry.dictionary).font(.caption2).foregroundStyle(.tertiary).lineLimit(1)
      }
      ForEach(Array(r.entry.glosses.enumerated()), id: \.offset) { i, g in
        Text("\(i + 1). \(g)").font(.body)
      }
      if !r.kanji.isEmpty {
        Divider()
        ForEach(r.kanji, id: \.character) { k in
          HStack(alignment: .top, spacing: 10) {
            Text(k.character).font(.system(size: 32))
            VStack(alignment: .leading, spacing: 2) {
              Text(k.meanings.joined(separator: ", ")).font(.subheadline)
              if !k.onyomi.isEmpty { Text("音: " + k.onyomi.joined(separator: "、")).font(.caption) }
              if !k.kunyomi.isEmpty {
                Text("訓: " + k.kunyomi.joined(separator: "、")).font(.caption)
              }
              if let s = k.strokeCount {
                Text("\(s) strokes").font(.caption2).foregroundStyle(.secondary)
              }
            }
          }
        }
      }
    }
    .padding(.vertical, 4)
  }

  private func mine(_ r: LookupResult) async {
    var audio: String?
    if let s = context.mediaStartMs, let e = context.mediaEndMs, let provider = audioClipProvider {
      audio = await provider(s, e)
    }
    if env.mine(
      r, sentence: context.sentence, translation: context.translation, source: context.source,
      mediaStartMs: context.mediaStartMs, mediaEndMs: context.mediaEndMs, audioFile: audio) != nil
    {
      minedIDs.insert(r.entry.id)
    }
  }
}

/// AI clause-by-clause grammar breakdown panel with chunk highlighting.
public struct AIBreakdownView: View {
  @EnvironmentObject var env: KotoriEnvironment
  public let sentence: String
  public let context: [String]
  public var focusIndex: Int?
  @State private var breakdown: GrammarBreakdown?
  @State private var error: String?
  @State private var selected: Int?

  public init(sentence: String, context: [String] = [], focusIndex: Int? = nil) {
    self.sentence = sentence
    self.context = context
    self.focusIndex = focusIndex
  }

  public var body: some View {
    NavigationStack {
      ScrollViewReader { proxy in
        List {
          Section {
            Text(sentence).font(.title3).textSelection(.enabled)
          }
          if let b = breakdown {
            Section("Translation") {
              Text(b.translation).font(.body)
              if let lit = b.literalTranslation {
                Text("Literal: \(lit)").font(.callout).foregroundStyle(.secondary)
              }
              if let reg = b.register { Text("Register: \(reg)").font(.caption) }
              if let n = b.nuance { Text(n).font(.callout) }
            }
            Section("Chunks") {
              ForEach(Array(b.chunks.enumerated()), id: \.offset) { i, c in
                chunkRow(c, selected: selected == i).id("chunk-\(i)")
                  .onTapGesture { selected = i }
              }
            }
            if !b.vocab.isEmpty {
              Section("Vocabulary") {
                ForEach(Array(b.vocab.enumerated()), id: \.offset) { _, v in
                  VStack(alignment: .leading) {
                    HStack {
                      RubyText(Furigana.align(surface: v.lemma, reading: v.reading), fontSize: 18)
                      Text(v.partOfSpeech).font(.caption).foregroundStyle(.secondary)
                    }
                    Text(v.meaning)
                    if let cj = v.conjugation {
                      Text(cj).font(.caption).foregroundStyle(.secondary)
                    }
                  }
                }
              }
            }
            if !b.grammar.isEmpty {
              Section("Grammar") {
                ForEach(Array(b.grammar.enumerated()), id: \.offset) { _, g in
                  VStack(alignment: .leading, spacing: 2) {
                    HStack {
                      Text(g.pattern).bold()
                      if let j = g.jlpt {
                        Text(j).font(.caption2).padding(3).background(
                          KotoriTheme.sage.opacity(0.25), in: Capsule())
                      }
                    }
                    Text(g.explanation).font(.callout)
                  }
                }
              }
            }
          } else if let e = error {
            Section {
              Label(e, systemImage: "exclamationmark.triangle").foregroundStyle(.red)
              Button("Retry") { Task { await load() } }
            }
          } else {
            ProgressView("Asking \(env.settings.ai.model)…").frame(maxWidth: .infinity)
          }
        }
        .onChange(of: selected) { _, newValue in
          if let i = newValue { withAnimation { proxy.scrollTo("chunk-\(i)", anchor: .center) } }
        }
      }
      .navigationTitle("AI Breakdown")
      .navigationBarTitleDisplayMode(.inline)
      .task { await load() }
    }
  }

  private func chunkRow(_ c: GrammarBreakdown.Chunk, selected: Bool) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack {
        RubyText(Furigana.align(surface: c.surface, reading: c.reading), fontSize: 20)
        Spacer()
        Text(c.role).font(.caption).foregroundStyle(.secondary)
      }
      if !c.textbookForm.isEmpty && c.textbookForm != c.surface {
        Text("📘 \(c.textbookForm)").font(.callout)
      }
      if let s = c.spokenEvolution { Text("🔥 \(s)").font(.callout) }
      if let g = c.grammarPattern { Text(g).font(.caption).foregroundStyle(KotoriTheme.sageDark) }
      Text(c.meaning)
      if let n = c.nuance { Text(n).font(.caption).foregroundStyle(.secondary) }
    }
    .padding(6)
    .background(
      selected ? KotoriTheme.highlight.opacity(0.35) : Color.clear,
      in: RoundedRectangle(cornerRadius: 8))
  }

  private func load() async {
    error = nil
    do {
      let b = try await env.explain(sentence, context: context)
      breakdown = b
      if let f = focusIndex { selected = b.chunkIndex(covering: f) }
    } catch let e as AIClientError {
      error = e.description
    } catch {
      self.error = error.localizedDescription
    }
  }
}
