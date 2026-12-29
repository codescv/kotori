import SwiftUI
import UniformTypeIdentifiers

/// Dictionary search (deinflection-aware) plus dictionary manager with Yomitan/JMdict import.
public struct DictionaryView: View {
  @EnvironmentObject var env: KotoriEnvironment
  @State private var query = ""
  @State private var results: [DictionaryEntry] = []
  @State private var lookup: LookupContext?
  @State private var showManager = false

  public init() {}

  public var body: some View {
    NavigationStack {
      List {
        if query.isEmpty {
          Section {
            Text("Search Japanese (kanji, kana, inflected forms like 食べさせられなかった) or English.")
              .foregroundStyle(.secondary)
          }
        }
        ForEach(results) { e in
          Button {
            lookup = LookupContext(sentence: e.expression, offset: 0, source: "Dictionary")
          } label: {
            VStack(alignment: .leading, spacing: 2) {
              HStack(alignment: .bottom) {
                RubyText(Furigana.align(surface: e.expression, reading: e.reading), fontSize: 20)
                Spacer()
                Text(e.partsOfSpeech).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
              }
              Text(e.glosses.joined(separator: "; ")).font(.callout).foregroundStyle(.primary)
                .lineLimit(2)
            }
          }
        }
      }
      .searchable(text: $query, prompt: "食べさせられなかった / eat")
      .task(id: query) {
        let q = query
        try? await Task.sleep(nanoseconds: 200_000_000)
        guard !Task.isCancelled else { return }
        let store = env.dictionary
        results = await Task.detached { (try? store.search(q)) ?? [] }.value
      }
      .navigationTitle("Dictionary")
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button {
            showManager = true
          } label: {
            Label("Dictionaries", systemImage: "books.vertical")
          }
        }
      }
      .sheet(item: $lookup) { ctx in
        LookupView(context: ctx).environmentObject(env).presentationDetents([.medium, .large])
      }
      .sheet(isPresented: $showManager) {
        DictionaryManagerView().environmentObject(env)
      }
    }
  }
}

/// Lists installed dictionaries and imports Yomitan `.zip`, JMdict `.json` and `.sqlite` files.
struct DictionaryManagerView: View {
  @EnvironmentObject var env: KotoriEnvironment
  @Environment(\.dismiss) private var dismiss
  @State private var importing = false
  @State private var busy = false

  var body: some View {
    NavigationStack {
      List {
        Section("Installed") {
          ForEach(env.dictionaries) { d in
            VStack(alignment: .leading, spacing: 2) {
              Text(d.title).font(.headline)
              Text(
                "\(d.termCount) terms · \(d.kanjiCount) kanji · \(d.metaCount) pitch/freq · rev \(d.revision)"
              )
              .font(.caption).foregroundStyle(.secondary)
            }
            .swipeActions {
              if d.title != StarterDictionary.title {
                Button(role: .destructive) {
                  try? env.dictionary.deleteDictionary(id: d.id)
                  env.refreshDictionaries()
                } label: {
                  Label("Delete", systemImage: "trash")
                }
              }
            }
          }
        }
        Section {
          Button {
            importing = true
          } label: {
            Label("Import Yomitan / JMdict dictionary…", systemImage: "square.and.arrow.down")
          }
          .disabled(busy)
          if busy { ProgressView("Importing… large dictionaries can take a minute") }
        } footer: {
          Text(
            "Supports Yomitan .zip archives (JMdict, JMnedict, KANJIDIC, NHK/Kanjium pitch accent, frequency lists), jmdict-simplified .json, loose Yomitan bank .json files, and Kotori .sqlite exports."
          )
        }
      }
      .navigationTitle("Dictionaries")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
      .fileImporter(
        isPresented: $importing,
        allowedContentTypes: [
          .zip, .json, UTType(filenameExtension: "sqlite") ?? .database, .database, .data,
        ]
      ) { result in
        guard case .success(let url) = result else { return }
        busy = true
        Task {
          await env.importDictionary(at: url)
          busy = false
        }
      }
    }
  }
}
