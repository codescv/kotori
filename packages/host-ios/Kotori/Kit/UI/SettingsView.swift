import SwiftUI

/// Settings: AI provider/proxy, AnkiConnect, SRS, reading/player preferences.
public struct SettingsView: View {
  @EnvironmentObject var env: KotoriEnvironment
  @State private var testingAnki = false
  @State private var testingAI = false

  public init() {}

  public var body: some View {
    NavigationStack {
      Form {
        aiSection
        ankiSection
        Section("Flashcards") {
          Picker("Scheduler", selection: $env.settings.scheduler) {
            ForEach(SchedulerKind.allCases, id: \.self) { Text($0.rawValue).tag($0) }
          }
          if env.settings.scheduler == .fsrs {
            VStack(alignment: .leading) {
              Text("Desired retention \(Int(env.settings.desiredRetention * 100))%")
              Slider(value: $env.settings.desiredRetention, in: 0.75...0.97, step: 0.01)
            }
          }
          Stepper(
            "New cards / day: \(env.settings.newCardsPerDay)", value: $env.settings.newCardsPerDay,
            in: 0...200, step: 5)
        }
        Section("Reading & Player") {
          Toggle("Show furigana", isOn: $env.settings.showFurigana)
          Toggle("Pause video on word tap", isOn: $env.settings.autoPauseOnLookup)
          Toggle("Auto-Pause at end of each line", isOn: $env.settings.autoPause)
          VStack(alignment: .leading) {
            Text("Subtitle size \(Int(env.settings.subtitleFontSize))pt")
            Slider(value: $env.settings.subtitleFontSize, in: 14...40, step: 1)
          }
          VStack(alignment: .leading) {
            Text("Speech rate")
            Slider(value: $env.settings.speechRate, in: 0.2...0.65)
          }
          Button("Test Japanese voice") {
            env.speech.speak("こんにちは、ことりです。", rate: env.settings.speechRate)
          }
          Toggle("Manga right-to-left", isOn: $env.settings.mangaRightToLeft)
          Toggle("Two-page spreads in landscape", isOn: $env.settings.mangaSpreadOnWideScreens)
          Toggle("Show cover alone in spreads", isOn: $env.settings.mangaCoverAlone)
        }
        Section("Storage") {
          LabeledContent("AI cache", value: "\(env.aiCache.count()) breakdowns")
          Button("Clear AI cache", role: .destructive) {
            try? env.aiCache.clear()
            env.objectWillChange.send()
          }
          LabeledContent("Cards", value: "\(env.cardStats.total)")
          LabeledContent("Dictionaries", value: "\(env.dictionaries.count)")
        }
        Section {
          Text("Kotori（小鳥 / 言採り）— Japanese immersion learning for anime, manga and text.")
            .font(.footnote).foregroundStyle(.secondary)
        }
      }
      .navigationTitle("Settings")
    }
  }

  private var aiSection: some View {
    Section {
      Picker("Provider", selection: $env.settings.ai.provider) {
        ForEach(AIProvider.allCases, id: \.self) { Text($0.rawValue).tag($0) }
      }
      SecureField("API key", text: $env.settings.ai.apiKey)
        .textInputAutocapitalization(.never).autocorrectionDisabled()
      TextField(
        env.settings.ai.provider == .gemini
          ? "Base URL (default Google AI Studio)" : "Base URL (e.g. https://api.openai.com/v1)",
        text: $env.settings.ai.baseURL
      )
      .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
      HStack {
        TextField("Model", text: $env.settings.ai.model)
          .textInputAutocapitalization(.never).autocorrectionDisabled()
        Menu {
          ForEach(modelPresets, id: \.self) { m in Button(m) { env.settings.ai.model = m } }
        } label: {
          Image(systemName: "chevron.down.circle")
        }
      }
      Picker("Explain in", selection: $env.settings.ai.language) {
        Text("简体中文").tag("zh-CN")
        Text("English").tag("en")
      }
      Button {
        Task {
          testingAI = true
          defer { testingAI = false }
          do {
            let b = try await env.explain("猫が好きです。")
            env.showToast("AI OK: \(b.translation)")
          } catch {
            env.showToast("AI error: \(error)")
          }
        }
      } label: {
        if testingAI { ProgressView() } else { Text("Test AI connection") }
      }
    } header: {
      Text("AI Grammar Breakdown")
    } footer: {
      Text(
        "Gemini or any OpenAI-compatible endpoint. Set a custom base URL to route through a proxy. Results are cached on device."
      )
    }
  }

  private var modelPresets: [String] {
    env.settings.ai.provider == .gemini
      ? ["gemini-2.5-flash-lite", "gemini-2.5-flash", "gemini-2.5-pro"]
      : ["gpt-4o-mini", "gpt-4.1-mini", "deepseek-chat", "qwen-plus"]
  }

  private var ankiSection: some View {
    Section {
      TextField("AnkiConnect URL", text: $env.settings.anki.url)
        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
      TextField("Deck", text: $env.settings.anki.deck)
      TextField("Note type", text: $env.settings.anki.noteType)
      SecureField("API key (optional)", text: $env.settings.anki.apiKey)
      NavigationLink("Field mapping") { FieldMapView() }
      Button {
        Task {
          testingAnki = true
          defer { testingAnki = false }
          do {
            let v = try await AnkiConnectClient(config: env.settings.anki).version()
            env.showToast("AnkiConnect v\(v) reachable")
          } catch {
            env.showToast("AnkiConnect: \(error.localizedDescription)")
          }
        }
      } label: {
        if testingAnki { ProgressView() } else { Text("Test connection") }
      }
    } header: {
      Text("Anki")
    } footer: {
      Text(
        "Run Anki with the AnkiConnect add-on on your Mac/PC and use its LAN address (webBindAddress 0.0.0.0), e.g. http://192.168.1.20:8765."
      )
    }
  }
}

/// Edits the AnkiConnect note-field → Kotori-column mapping.
struct FieldMapView: View {
  @EnvironmentObject var env: KotoriEnvironment
  @State private var newField = ""

  var body: some View {
    Form {
      ForEach(env.settings.anki.fieldMap.keys.sorted(), id: \.self) { field in
        Picker(
          field,
          selection: Binding(
            get: { env.settings.anki.fieldMap[field] ?? "" },
            set: { env.settings.anki.fieldMap[field] = $0 })
        ) {
          ForEach(AnkiExport.columns, id: \.self) { Text($0).tag($0) }
        }
      }
      .onDelete { idx in
        let keys = env.settings.anki.fieldMap.keys.sorted()
        for i in idx { env.settings.anki.fieldMap[keys[i]] = nil }
      }
      HStack {
        TextField("Add note field", text: $newField)
        Button("Add") {
          let f = newField.trimmingCharacters(in: .whitespaces)
          guard !f.isEmpty else { return }
          env.settings.anki.fieldMap[f] = "Expression"
          newField = ""
        }
      }
    }
    .navigationTitle("Field mapping")
  }
}
