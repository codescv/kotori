import SwiftUI
import UniformTypeIdentifiers

/// Anki `.tsv` export document.
struct TSVFile: FileDocument {
  static var readableContentTypes: [UTType] { [.tabSeparatedText, .plainText] }
  var text: String

  init(text: String) { self.text = text }
  init(configuration: ReadConfiguration) throws {
    text = String(decoding: configuration.file.regularFileContents ?? Data(), as: UTF8.self)
  }
  func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
    FileWrapper(regularFileWithContents: Data(text.utf8))
  }
}

/// SRS review session: due queue, furigana front → reading/pitch/meaning/sentence back,
/// Again/Hard/Good/Easy with interval previews.
public struct ReviewView: View {
  @EnvironmentObject var env: KotoriEnvironment
  @State private var queue: [Flashcard] = []
  @State private var revealed = false
  @State private var showDeck = false
  @State private var loaded = false
  @StateObject private var clips = AudioClipPlayer()

  public init() {}

  public var body: some View {
    NavigationStack {
      VStack(spacing: 16) {
        statsBar
        if let card = queue.first {
          cardView(card)
          Spacer(minLength: 0)
          if revealed {
            gradeButtons(card)
          } else {
            Button {
              withAnimation { revealed = true }
              if let clip = card.audioFile { clips.play(clip, in: env.mediaURL) }
            } label: {
              Text("Show answer").frame(maxWidth: .infinity).padding(.vertical, 6)
            }
            .buttonStyle(.borderedProminent)
            .tint(KotoriTheme.sage)
          }
        } else {
          Spacer()
          VStack(spacing: 10) {
            Image(systemName: "checkmark.seal").font(.system(size: 52)).foregroundStyle(
              KotoriTheme.sage)
            Text(
              loaded
                ? "No cards due. Mine words from anime, manga or text with the ＋ button."
                : "Loading…"
            )
            .multilineTextAlignment(.center).foregroundStyle(.secondary)
          }
          Spacer()
        }
      }
      .padding()
      .navigationTitle("Review")
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button {
            showDeck = true
          } label: {
            Label("Deck", systemImage: "rectangle.stack")
          }
        }
      }
      .sheet(isPresented: $showDeck, onDismiss: reload) {
        DeckView().environmentObject(env)
      }
      .onAppear(perform: reload)
    }
  }

  private func reload() {
    queue = (try? env.cards.dueQueue(newLimit: env.settings.newCardsPerDay)) ?? []
    revealed = false
    loaded = true
    env.refreshStats()
  }

  private var statsBar: some View {
    HStack {
      Label("\(env.cardStats.due) due", systemImage: "clock")
      Spacer()
      Label("\(env.cardStats.new) new", systemImage: "sparkle")
      Spacer()
      Label("\(env.cardStats.reviewedToday) today", systemImage: "checkmark")
      Spacer()
      Text(env.settings.scheduler.rawValue).font(.caption).padding(4).background(
        KotoriTheme.sage.opacity(0.2), in: Capsule())
    }
    .font(.caption)
    .foregroundStyle(.secondary)
  }

  private func cardView(_ card: Flashcard) -> some View {
    VStack(spacing: 14) {
      RubyText(card.ruby, fontSize: 40, showFurigana: revealed)
        .padding(.top, 20)
      if !card.sentence.isEmpty {
        Text(card.sentence).font(.title3).multilineTextAlignment(.center)
      }
      if revealed {
        Divider()
        Text(card.reading).font(.title2).foregroundStyle(.secondary)
        ForEach(card.pitch, id: \.self) { p in
          PitchAccentView(pattern: PitchAccent.pattern(reading: card.reading, downstep: p))
        }
        Text(card.meaning).font(.title3).multilineTextAlignment(.center)
        if !card.sentenceTranslation.isEmpty {
          Text(card.sentenceTranslation).font(.callout).foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
        }
        HStack {
          if let clip = card.audioFile {
            Button {
              if !clips.play(clip, in: env.mediaURL) {
                env.showToast(clips.lastError ?? "Audio clip unavailable")
              }
            } label: {
              Label("Clip", systemImage: "waveform")
            }
            .accessibilityLabel("Play mined audio clip")
          }
          Button {
            env.speech.speak(card.reading, rate: env.settings.speechRate)
          } label: {
            Label("Word", systemImage: "speaker.wave.2")
          }
          if !card.sentence.isEmpty {
            Button {
              env.speech.speak(card.sentence, rate: env.settings.speechRate)
            } label: {
              Label("Sentence", systemImage: "text.bubble")
            }
          }
        }
        .buttonStyle(.bordered)
        if !card.sourceTitle.isEmpty {
          Text(card.sourceTitle).font(.caption2).foregroundStyle(.tertiary)
        }
      }
    }
    .frame(maxWidth: .infinity)
    .padding()
    .background(KotoriTheme.surface, in: RoundedRectangle(cornerRadius: 16))
    .onTapGesture { withAnimation { revealed = true } }
  }

  private func gradeButtons(_ card: Flashcard) -> some View {
    let previews = env.scheduler.previews(card.scheduling)
    return HStack(spacing: 8) {
      ForEach(ReviewRating.allCases, id: \.self) { r in
        Button {
          grade(card, r)
        } label: {
          VStack(spacing: 2) {
            Text(previews[r] ?? "").font(.caption2)
            Text(r.label).font(.callout.bold())
          }
          .frame(maxWidth: .infinity)
          .padding(.vertical, 6)
        }
        .buttonStyle(.borderedProminent)
        .tint(color(r))
      }
    }
  }

  private func color(_ r: ReviewRating) -> Color {
    switch r {
    case .again: return .red
    case .hard: return .orange
    case .good: return KotoriTheme.sageDark
    case .easy: return .blue
    }
  }

  private func grade(_ card: Flashcard, _ r: ReviewRating) {
    clips.stop()
    guard let next = try? env.cards.review(card, rating: r, scheduler: env.scheduler) else {
      return
    }
    queue.removeFirst()
    // Re-queue same-session learning steps that become due within 20 minutes.
    if next.scheduling.due.timeIntervalSinceNow < 20 * 60 && next.scheduling.state != .review {
      queue.append(next)
    }
    revealed = false
    env.refreshStats()
  }
}

/// Deck browser + Anki `.tsv` export + AnkiConnect push.
struct DeckView: View {
  @EnvironmentObject var env: KotoriEnvironment
  @Environment(\.dismiss) private var dismiss
  @State private var cards: [Flashcard] = []
  @State private var query = ""
  @State private var exporting = false
  @State private var pushing = false

  var body: some View {
    NavigationStack {
      List {
        ForEach(filtered) { c in
          VStack(alignment: .leading, spacing: 2) {
            HStack {
              RubyText(c.ruby, fontSize: 18)
              Spacer()
              Text(c.scheduling.state.rawValue).font(.caption2).foregroundStyle(.secondary)
              Text(Scheduler.format(max(0, c.scheduling.due.timeIntervalSinceNow))).font(.caption2)
                .monospacedDigit()
            }
            Text(c.meaning).font(.caption).lineLimit(2)
            if !c.sentence.isEmpty {
              Text(c.sentence).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
            }
          }
        }
        .onDelete { idx in
          for i in idx { try? env.cards.delete(id: filtered[i].id) }
          reload()
        }
      }
      .searchable(text: $query)
      .navigationTitle("Deck (\(cards.count))")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
        ToolbarItem(placement: .primaryAction) {
          Menu {
            Button {
              exporting = true
            } label: {
              Label("Export Anki .tsv", systemImage: "square.and.arrow.up")
            }
            Button {
              Task { await push() }
            } label: {
              Label("Push to AnkiConnect", systemImage: "arrow.up.circle")
            }
          } label: {
            if pushing { ProgressView() } else { Image(systemName: "square.and.arrow.up") }
          }
          .disabled(cards.isEmpty)
        }
      }
      .fileExporter(
        isPresented: $exporting,
        document: TSVFile(text: AnkiExport.tsv(cards, deck: env.settings.anki.deck)),
        contentType: .tabSeparatedText, defaultFilename: "kotori-anki"
      ) { result in
        if case .success = result { env.showToast("Exported \(cards.count) cards") }
      }
      .onAppear(perform: reload)
    }
  }

  private var filtered: [Flashcard] {
    let q = query.trimmingCharacters(in: .whitespaces)
    guard !q.isEmpty else { return cards }
    return cards.filter {
      $0.expression.contains(q) || $0.reading.contains(Kana.toHiragana(q))
        || $0.meaning.localizedCaseInsensitiveContains(q)
    }
  }

  private func reload() {
    cards = (try? env.cards.all()) ?? []
  }

  private func push() async {
    pushing = true
    defer { pushing = false }
    do {
      let media = env.mediaURL
      let ids = try await AnkiConnectClient(config: env.settings.anki).push(cards) { card in
        card.audioFile.flatMap { AudioClipPlayer.clipURL($0, in: media) }.flatMap {
          try? Data(contentsOf: $0)
        }
      }
      env.showToast("Pushed \(ids.count) notes to Anki")
    } catch {
      env.showToast("AnkiConnect: \(error)")
    }
  }
}
