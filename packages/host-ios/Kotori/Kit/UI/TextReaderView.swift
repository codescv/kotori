import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// State for the immersion text reader.
@MainActor
public final class TextReaderViewModel: ObservableObject {
  @Published public private(set) var document: TextDocument?
  @Published public var chapter = 0
  @Published public private(set) var tokenized: [Int: [Token]] = [:]
  @Published public var errorMessage: String?
  private let tokenizer: JapaneseTokenizer
  private var tokenizeTask: Task<Void, Never>?

  public init(tokenizer: JapaneseTokenizer) {
    self.tokenizer = tokenizer
  }

  public func load(_ doc: TextDocument) {
    document = doc
    chapter = 0
    retokenize()
  }

  public func open(_ url: URL) {
    let s = url.startAccessingSecurityScopedResource()
    defer { if s { url.stopAccessingSecurityScopedResource() } }
    do {
      load(try TextExtractor.document(at: url))
    } catch {
      errorMessage = "Could not open \(url.lastPathComponent): \(error)"
    }
  }

  public var paragraphs: [String] {
    guard let d = document, d.chapters.indices.contains(chapter) else { return [] }
    return d.chapters[chapter].paragraphs
  }

  public func retokenize() {
    tokenizeTask?.cancel()
    tokenized = [:]
    let paras = paragraphs
    let tokenizer = self.tokenizer
    tokenizeTask = Task { @MainActor [weak self] in
      for (i, p) in paras.enumerated() {
        if Task.isCancelled { return }
        let tokens = await Task.detached(priority: .userInitiated) { tokenizer.tokenize(p) }.value
        if Task.isCancelled { return }
        self?.tokenized[i] = tokens
      }
    }
  }
}

/// Immersion text / EPUB / HTML / clipboard reader with furigana toggle and tap-to-lookup.
public struct TextReaderView: View {
  @EnvironmentObject var env: KotoriEnvironment
  @StateObject private var vm: TextReaderViewModel
  @State private var importing = false
  @State private var pasting = false
  @State private var draft = ""
  @State private var lookup: LookupContext?
  @State private var aiSentence: String?

  public init(tokenizer: JapaneseTokenizer) {
    _vm = StateObject(wrappedValue: TextReaderViewModel(tokenizer: tokenizer))
  }

  public var body: some View {
    Group {
      if vm.document == nil {
        emptyState
      } else {
        reader
      }
    }
    .navigationTitle(vm.document?.title ?? "Text")
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItemGroup(placement: .topBarTrailing) {
        Toggle(
          isOn: Binding(get: { env.settings.showFurigana }, set: { env.settings.showFurigana = $0 })
        ) {
          Text("ふ").font(.headline)
        }
        .toggleStyle(.button)
        .accessibilityLabel("Furigana")
        Menu {
          Button {
            pasteFromClipboard()
          } label: {
            Label("Paste from clipboard", systemImage: "doc.on.clipboard")
          }
          Button {
            pasting = true
          } label: {
            Label("Type / paste text…", systemImage: "keyboard")
          }
          Button {
            importing = true
          } label: {
            Label("Open EPUB / HTML / TXT…", systemImage: "doc.text")
          }
          if let d = vm.document, d.chapters.count > 1 {
            Divider()
            Picker("Chapter", selection: $vm.chapter) {
              ForEach(d.chapters) { c in Text(c.title).tag(c.index) }
            }
          }
        } label: {
          Image(systemName: "plus.circle")
        }
      }
    }
    .onChange(of: vm.chapter) { _, _ in vm.retokenize() }
    .fileImporter(
      isPresented: $importing,
      allowedContentTypes: [UTType(filenameExtension: "epub") ?? .data, .html, .plainText, .text]
    ) { result in
      if case .success(let url) = result { vm.open(url) }
    }
    .sheet(isPresented: $pasting) {
      NavigationStack {
        TextEditor(text: $draft)
          .padding()
          .navigationTitle("Japanese text")
          .navigationBarTitleDisplayMode(.inline)
          .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { pasting = false } }
            ToolbarItem(placement: .confirmationAction) {
              Button("Read") {
                vm.load(TextExtractor.document(fromText: draft, title: "Text"))
                pasting = false
              }
              .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
          }
      }
    }
    .sheet(item: $lookup) { ctx in
      LookupView(context: ctx).environmentObject(env).presentationDetents([.medium, .large])
    }
    .sheet(
      item: Binding(
        get: { aiSentence.map { IdentifiedString(value: $0) } }, set: { aiSentence = $0?.value })
    ) { s in
      AIBreakdownView(sentence: s.value).environmentObject(env).presentationDetents([
        .medium, .large,
      ])
    }
    .alert(
      "Reader",
      isPresented: Binding(
        get: { vm.errorMessage != nil }, set: { if !$0 { vm.errorMessage = nil } })
    ) {
      Button("OK", role: .cancel) {}
    } message: {
      Text(vm.errorMessage ?? "")
    }
  }

  private var emptyState: some View {
    VStack(spacing: 14) {
      Image(systemName: "text.book.closed").font(.system(size: 52)).foregroundStyle(
        KotoriTheme.sage)
      Text(
        "Paste Japanese text or open an EPUB / HTML / TXT file to read with furigana and tap-to-lookup."
      )
      .multilineTextAlignment(.center).foregroundStyle(.secondary).padding(.horizontal, 32)
      HStack {
        Button("Paste") { pasteFromClipboard() }.buttonStyle(.borderedProminent).tint(
          KotoriTheme.sage)
        Button("Open file") { importing = true }.buttonStyle(.bordered)
        Button("Sample") {
          vm.load(
            TextExtractor.document(
              fromText: "私は日本語を勉強しています。\n昨日、猫に魚を食べさせられなかった。\n明日は雨が降らなければ、友達と学校へ行きます。",
              title: "Sample"))
        }
        .buttonStyle(.bordered)
      }
    }
  }

  private var reader: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 18) {
        ForEach(Array(vm.paragraphs.enumerated()), id: \.offset) { i, para in
          if let tokens = vm.tokenized[i] {
            InteractiveText(tokens: tokens, fontSize: 21, showFurigana: env.settings.showFurigana) {
              token in
              lookup = LookupContext(
                sentence: sentence(containing: token.start, in: para).text,
                offset: sentence(containing: token.start, in: para).offset,
                source: vm.document?.title ?? "",
                neighbors: Array(vm.paragraphs[max(0, i - 1)..<min(vm.paragraphs.count, i + 2)]))
            }
            .contextMenu {
              Button {
                aiSentence = para
              } label: {
                Label("AI grammar breakdown", systemImage: "sparkles")
              }
              Button {
                env.speech.speak(para, rate: env.settings.speechRate)
              } label: {
                Label("Speak", systemImage: "speaker.wave.2")
              }
              Button {
                UIPasteboard.general.string = para
              } label: {
                Label("Copy", systemImage: "doc.on.doc")
              }
            }
          } else {
            Text(para).font(.system(size: 21)).foregroundStyle(.secondary)
          }
        }
      }
      .padding()
    }
  }

  /// The sentence of `paragraph` containing character `index`, and the index relative to it.
  private func sentence(containing index: Int, in paragraph: String) -> (text: String, offset: Int)
  {
    var start = 0
    for s in TextExtractor.sentences(paragraph) {
      let end = start + s.count
      if index < end { return (s, index - start) }
      start = end
    }
    return (paragraph, index)
  }

  private func pasteFromClipboard() {
    if let s = UIPasteboard.general.string, !s.isEmpty {
      vm.load(TextExtractor.document(fromText: s, title: "Clipboard"))
    } else {
      draft = ""
      pasting = true
    }
  }
}

struct IdentifiedString: Identifiable {
  let value: String
  var id: String { value }
}
