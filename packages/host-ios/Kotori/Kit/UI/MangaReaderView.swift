import SwiftUI
import UIKit
import UniformTypeIdentifiers
import Vision

/// On-device Japanese OCR with Apple Vision (`VNRecognizeTextRequest`, `ja-JP`).
public enum VisionOCR {
  /// Recognized lines with Vision-normalized bounding boxes.
  public static func recognize(_ image: CGImage) async throws -> [(text: String, box: CGRect)] {
    return try await Task.detached(priority: .userInitiated) {
      () throws -> [(text: String, box: CGRect)] in
      let request = VNRecognizeTextRequest()
      request.recognitionLevel = .accurate
      request.recognitionLanguages = ["ja-JP", "en-US"]
      request.usesLanguageCorrection = true
      request.automaticallyDetectsLanguage = false
      let handler = VNImageRequestHandler(cgImage: image, options: [:])
      try handler.perform([request])
      let observations = request.results ?? []
      return observations.compactMap { obs -> (text: String, box: CGRect)? in
        guard let top = obs.topCandidates(1).first else { return nil }
        return (text: top.string, box: obs.boundingBox)
      }
    }.value
  }

  /// OCRs a page image into manga text blocks.
  public static func page(imageData: Data, path: String) async throws -> MangaPageOCR? {
    guard let ui = UIImage(data: imageData), let cg = ui.cgImage else { return nil }
    let size = CGSize(width: cg.width, height: cg.height)
    let lines = try await recognize(cg)
    let blocks = VisionGeometry.blocks(from: lines, imageSize: size)
    return MangaPageOCR(
      imagePath: path, width: Double(size.width), height: Double(size.height), blocks: blocks)
  }
}

/// State for the manga reader.
@MainActor
public final class MangaReaderViewModel: ObservableObject {
  @Published public private(set) var volume: MangaVolume?
  @Published public var page = 0
  @Published public var showOCRBoxes = true
  @Published public private(set) var ocrRunning = false
  @Published public private(set) var ocrProgress = ""
  @Published public var errorMessage: String?
  /// Bumped when OCR for any page changes so overlays refresh.
  @Published public private(set) var ocrRevision = 0
  private var imageCache: [Int: UIImage] = [:]
  private var cacheOrder: [Int] = []
  /// Security-scoped URL of the open volume (released on re-open and deinit).
  nonisolated(unsafe) private var scoped: URL?

  public init() {}

  deinit {
    scoped?.stopAccessingSecurityScopedResource()
  }

  public func open(_ url: URL) {
    let didStart = url.startAccessingSecurityScopedResource()
    // Release the new scope if opening fails; release the previous one only once replaced.
    func abandon() { if didStart { url.stopAccessingSecurityScopedResource() } }
    do {
      var isDir: ObjCBool = false
      FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir)
      let v =
        isDir.boolValue ? try MangaVolume.open(folder: url) : try MangaVolume.open(archive: url)
      guard !v.pages.isEmpty else {
        abandon()
        errorMessage = "No images found in \(url.lastPathComponent)"
        return
      }
      scoped?.stopAccessingSecurityScopedResource()
      scoped = didStart ? url : nil
      volume = v
      page = 0
      imageCache.removeAll()
      cacheOrder.removeAll()
      ocrRevision += 1
    } catch {
      abandon()
      errorMessage = "Could not open \(url.lastPathComponent): \(error)"
    }
  }

  public func attachMokuro(_ url: URL) {
    let s = url.startAccessingSecurityScopedResource()
    defer { if s { url.stopAccessingSecurityScopedResource() } }
    do {
      let doc = try MokuroParser.parse(Data(contentsOf: url))
      volume?.attach(doc)
      ocrRevision += 1
    } catch {
      errorMessage = "Invalid .mokuro file: \(error)"
    }
  }

  public func image(_ index: Int) -> UIImage? {
    if let img = imageCache[index] { return img }
    guard let v = volume, let data = try? v.imageData(page: index), let img = UIImage(data: data)
    else { return nil }
    imageCache[index] = img
    cacheOrder.append(index)
    if cacheOrder.count > 12 { imageCache[cacheOrder.removeFirst()] = nil }
    return img
  }

  public func ocr(_ index: Int) -> MangaPageOCR? {
    _ = ocrRevision
    return volume?.ocrPage(index)
  }

  /// Runs Vision OCR on the given pages (skipping pages that already have mokuro OCR unless forced).
  public func runVisionOCR(pages: [Int], force: Bool = false) async {
    guard let v = volume, !ocrRunning else { return }
    ocrRunning = true
    defer {
      ocrRunning = false
      ocrProgress = ""
    }
    for (n, i) in pages.enumerated() {
      if !force, let existing = v.ocrPage(i), !existing.blocks.isEmpty { continue }
      ocrProgress = "OCR \(n + 1)/\(pages.count)"
      do {
        let data = try v.imageData(page: i)
        if let result = try await VisionOCR.page(imageData: data, path: v.pages[i]) {
          v.setOCR(result, at: i)
          ocrRevision += 1
        }
      } catch {
        errorMessage = "OCR failed on page \(i + 1): \(error.localizedDescription)"
        return
      }
    }
  }

  public func exportMokuroData() -> Data? {
    guard let v = volume else { return nil }
    return try? MokuroParser.serialize(v.exportMokuro())
  }
}

/// A `.mokuro` export document for `fileExporter`.
struct MokuroFile: FileDocument {
  static var readableContentTypes: [UTType] { [.json] }
  var data: Data

  init(data: Data) { self.data = data }
  init(configuration: ReadConfiguration) throws {
    data = configuration.file.regularFileContents ?? Data()
  }
  func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
    FileWrapper(regularFileWithContents: data)
  }
}

/// Manga reader: CBZ/ZIP/folder pages, `.mokuro` overlays and live Vision OCR with tap-to-lookup,
/// RTL paging and iPad two-page spreads.
public struct MangaReaderView: View {
  @EnvironmentObject var env: KotoriEnvironment
  @StateObject private var vm = MangaReaderViewModel()
  @State private var importKind: ImportKind?
  @State private var lookup: LookupContext?
  @State private var exporting = false

  enum ImportKind: Identifiable {
    case archive, folder, mokuro
    var id: Int { hashValue }
  }

  public init() {}

  public var body: some View {
    GeometryReader { geo in
      let spreadMode =
        env.settings.mangaSpreadOnWideScreens && geo.size.width > geo.size.height * 1.1
      Group {
        if let v = vm.volume {
          pager(volume: v, spread: spreadMode)
        } else {
          emptyState
        }
      }
      .frame(width: geo.size.width, height: geo.size.height)
    }
    .background(Color(.systemBackground))
    .navigationTitle(vm.volume.map { "\($0.title) · \(vm.page + 1)/\($0.pages.count)" } ?? "Manga")
    .navigationBarTitleDisplayMode(.inline)
    .toolbar { toolbar }
    .fileImporter(
      isPresented: Binding(get: { importKind != nil }, set: { if !$0 { importKind = nil } }),
      allowedContentTypes: allowedTypes
    ) { result in
      if case .success(let url) = result {
        switch importKind {
        case .mokuro: vm.attachMokuro(url)
        default: vm.open(url)
        }
      }
      importKind = nil
    }
    .fileExporter(
      isPresented: $exporting, document: MokuroFile(data: vm.exportMokuroData() ?? Data()),
      contentType: .json,
      defaultFilename: (vm.volume?.title ?? "volume") + ".mokuro"
    ) { _ in }
    .sheet(item: $lookup) { ctx in
      LookupView(context: ctx).environmentObject(env).presentationDetents([.medium, .large])
    }
    .alert(
      "Manga",
      isPresented: Binding(
        get: { vm.errorMessage != nil }, set: { if !$0 { vm.errorMessage = nil } })
    ) {
      Button("OK", role: .cancel) {}
    } message: {
      Text(vm.errorMessage ?? "")
    }
  }

  private var allowedTypes: [UTType] {
    switch importKind {
    case .folder: return [.folder]
    case .mokuro: return [UTType(filenameExtension: "mokuro") ?? .json, .json]
    default: return [.zip, UTType(filenameExtension: "cbz") ?? .zip, .archive]
    }
  }

  @ToolbarContentBuilder
  private var toolbar: some ToolbarContent {
    ToolbarItem(placement: .topBarTrailing) {
      Menu {
        Button {
          importKind = .archive
        } label: {
          Label("Open CBZ / ZIP…", systemImage: "doc.zipper")
        }
        Button {
          importKind = .folder
        } label: {
          Label("Open image folder…", systemImage: "folder")
        }
        Button {
          importKind = .mokuro
        } label: {
          Label("Attach .mokuro…", systemImage: "text.viewfinder")
        }
        .disabled(vm.volume == nil)
        Divider()
        Button {
          Task { await vm.runVisionOCR(pages: [vm.page], force: true) }
        } label: {
          Label("Live OCR this page (Vision)", systemImage: "eye")
        }
        .disabled(vm.volume == nil || vm.ocrRunning)
        Button {
          Task { await vm.runVisionOCR(pages: Array(0..<(vm.volume?.pages.count ?? 0))) }
        } label: {
          Label("OCR all raw pages", systemImage: "eye.square")
        }
        .disabled(vm.volume == nil || vm.ocrRunning)
        Button {
          exporting = true
        } label: {
          Label("Export .mokuro", systemImage: "square.and.arrow.up")
        }
        .disabled(vm.volume == nil)
        Divider()
        Toggle(isOn: $vm.showOCRBoxes) { Label("Show text boxes", systemImage: "rectangle.dashed") }
        Toggle(
          isOn: Binding(
            get: { env.settings.mangaRightToLeft }, set: { env.settings.mangaRightToLeft = $0 })
        ) {
          Label("Right-to-left", systemImage: "arrow.left")
        }
        Toggle(
          isOn: Binding(
            get: { env.settings.mangaSpreadOnWideScreens },
            set: { env.settings.mangaSpreadOnWideScreens = $0 })
        ) {
          Label("Two-page spreads (landscape)", systemImage: "book")
        }
      } label: {
        if vm.ocrRunning {
          HStack {
            ProgressView()
            Text(vm.ocrProgress).font(.caption)
          }
        } else {
          Image(systemName: "ellipsis.circle")
        }
      }
    }
  }

  private var emptyState: some View {
    VStack(spacing: 14) {
      Image(systemName: "book.pages").font(.system(size: 52)).foregroundStyle(KotoriTheme.sage)
      Text(
        "Open a .cbz/.zip manga or an image folder. Mokuro OCR is detected automatically; raw pages get live on-device OCR."
      )
      .multilineTextAlignment(.center).foregroundStyle(.secondary).padding(.horizontal, 32)
      HStack {
        Button("Open CBZ") { importKind = .archive }.buttonStyle(.borderedProminent).tint(
          KotoriTheme.sage)
        Button("Open folder") { importKind = .folder }.buttonStyle(.bordered)
      }
    }
  }

  @ViewBuilder
  private func pager(volume v: MangaVolume, spread: Bool) -> some View {
    let rtl = env.settings.mangaRightToLeft
    if spread {
      let spreads = MangaLayout.spreads(
        pageCount: v.pages.count, coverAlone: env.settings.mangaCoverAlone, rightToLeft: rtl)
      let order = rtl ? Array(spreads.indices.reversed()) : Array(spreads.indices)
      TabView(
        selection: Binding(
          get: { MangaLayout.spreadIndex(containing: vm.page, in: spreads) },
          set: { vm.page = spreads[$0].min() ?? 0 })
      ) {
        ForEach(order, id: \.self) { si in
          HStack(spacing: 0) {
            ForEach(spreads[si], id: \.self) { p in pageView(p) }
          }
          .tag(si)
        }
      }
      .tabViewStyle(.page(indexDisplayMode: .never))
    } else {
      let order = rtl ? Array(v.pages.indices.reversed()) : Array(v.pages.indices)
      TabView(selection: $vm.page) {
        ForEach(order, id: \.self) { p in
          pageView(p).tag(p)
        }
      }
      .tabViewStyle(.page(indexDisplayMode: .never))
    }
  }

  private func pageView(_ index: Int) -> some View {
    GeometryReader { geo in
      let container = CGRect(origin: .zero, size: geo.size)
      if let img = vm.image(index) {
        let displayed = MangaLayout.aspectFit(imageSize: img.size, in: container)
        let ocr = vm.ocr(index)
        let imageSize = ocrImageSize(ocr, fallback: img.size)
        ZStack(alignment: .topLeading) {
          Image(uiImage: img)
            .resizable()
            .frame(width: displayed.width, height: displayed.height)
            .offset(x: displayed.minX, y: displayed.minY)
          if vm.showOCRBoxes, let ocr = ocr {
            ForEach(ocr.blocks) { block in
              let r = MangaLayout.viewRect(block.box, imageSize: imageSize, displayed: displayed)
              RoundedRectangle(cornerRadius: 3)
                .stroke(
                  block.source == .vision
                    ? Color.orange.opacity(0.7) : KotoriTheme.sage.opacity(0.8), lineWidth: 1.2
                )
                .background(Color.white.opacity(0.001))
                .frame(width: r.width, height: r.height)
                .offset(x: r.minX, y: r.minY)
                .allowsHitTesting(false)
            }
          }
        }
        .frame(width: geo.size.width, height: geo.size.height, alignment: .topLeading)
        .contentShape(Rectangle())
        .onTapGesture(coordinateSpace: .local) { location in
          handleTap(location, page: index, ocr: ocr, imageSize: imageSize, displayed: displayed)
        }
      } else {
        ProgressView().frame(width: geo.size.width, height: geo.size.height)
      }
    }
  }

  private func ocrImageSize(_ ocr: MangaPageOCR?, fallback: CGSize) -> CGSize {
    if let o = ocr, o.width > 0, o.height > 0 { return CGSize(width: o.width, height: o.height) }
    return fallback
  }

  private func handleTap(
    _ location: CGPoint, page: Int, ocr: MangaPageOCR?, imageSize: CGSize, displayed: CGRect
  ) {
    let p = MangaLayout.imagePoint(location, imageSize: imageSize, displayed: displayed)
    guard let ocr = ocr, let block = ocr.block(at: p) else { return }
    let offset = block.characterOffset(at: p) ?? 0
    let neighbors = ocr.blocks.map(\.text)
    lookup = LookupContext(
      sentence: block.text, offset: offset, source: "\(vm.volume?.title ?? "Manga") p.\(page + 1)",
      neighbors: neighbors)
  }
}
