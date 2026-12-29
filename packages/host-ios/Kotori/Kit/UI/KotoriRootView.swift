import SwiftUI

/// Top-level tab navigation: Watch · Read (Manga / Text) · Review · Dictionary · Settings.
public struct KotoriRootView: View {
  @EnvironmentObject var env: KotoriEnvironment
  @State private var tab = Tab.watch
  @State private var readMode = ReadMode.manga

  enum Tab: Hashable { case watch, read, review, dictionary, settings }
  enum ReadMode: String, CaseIterable, Hashable {
    case manga = "Manga"
    case text = "Text"
  }

  public init() {}

  public var body: some View {
    TabView(selection: $tab) {
      PlayerView(tokenizer: env.tokenizer)
        .tabItem { Label("Watch", systemImage: "play.tv") }
        .tag(Tab.watch)
      NavigationStack {
        Group {
          switch readMode {
          case .manga: MangaReaderView()
          case .text: TextReaderView(tokenizer: env.tokenizer)
          }
        }
        .toolbar {
          ToolbarItem(placement: .principal) {
            Picker("Mode", selection: $readMode) {
              ForEach(ReadMode.allCases, id: \.self) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
            .frame(width: 180)
          }
        }
      }
      .tabItem { Label("Read", systemImage: "book") }
      .tag(Tab.read)
      ReviewView()
        .tabItem { Label("Review", systemImage: "rectangle.on.rectangle.angled") }
        .badge(env.cardStats.due)
        .tag(Tab.review)
      DictionaryView()
        .tabItem { Label("Dictionary", systemImage: "character.book.closed.ja") }
        .tag(Tab.dictionary)
      SettingsView()
        .tabItem { Label("Settings", systemImage: "gearshape") }
        .tag(Tab.settings)
    }
    .tint(KotoriTheme.sageDark)
    .overlay(alignment: .bottom) {
      if let t = env.toast {
        ToastView(message: t).transition(.move(edge: .bottom).combined(with: .opacity))
      }
    }
    .animation(.easeInOut, value: env.toast)
  }
}
