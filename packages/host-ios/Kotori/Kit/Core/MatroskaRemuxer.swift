import Foundation

#if canImport(AVFAudio)
  import AVFAudio
  import AudioToolbox
#endif
#if canImport(AVFoundation)
  import AVFoundation
#endif

// Pure Swift Matroska (`.mkv`) demuxer + zero-reencode ISO BMFF (`.mp4`) remuxer.
//
// iOS `AVFoundation` / `WKWebView` cannot open Matroska at all, even though the hardware decodes
// the HEVC Main 10 / H.264 streams inside. `MatroskaRemuxer` copies the compressed video packets
// untouched into an `.mp4` (`hvc1` / `avc1`, B-frame `stts` + `ctts`). Opus audio is copied too
// (ISO BMFF `Opus` sample entry + `dOps`, played natively by AVFoundation / WebKit), so a full
// 24-minute episode remuxes in about a second with no audio decoding at all. Other codecs (FLAC,
// AC-3, E-AC-3, MP2 — or Opus on a system that cannot play `Opus` in MP4) are converted to
// AAC-LC with the system `AVAudioConverter` / `AudioToolbox` codecs; AAC and MP3 are copied.
// Embedded `S_TEXT/ASS|SSA|UTF8` subtitle tracks are extracted into sidecar files that the web
// layer's `scanMedia` attaches automatically.

/// Errors raised while demuxing / remuxing Matroska files.
public enum MatroskaError: Error, Equatable, CustomStringConvertible, Sendable {
  case notMatroska
  case truncated
  case unsupported(String)
  case io(String)

  public var description: String {
    switch self {
    case .notMatroska: return "not a Matroska/WebM file"
    case .truncated: return "truncated Matroska file"
    case .unsupported(let what): return "unsupported Matroska content: \(what)"
    case .io(let what): return "I/O error: \(what)"
    }
  }
}

// MARK: - EBML primitives

/// EBML variable-length integers (RFC 8794 §4).
public enum EBML {
  /// Marker for an element of unknown size (all value bits set), e.g. live-streamed `Cluster`s.
  public static let unknownSize = UInt64.max

  /// Total length (1...8) of a VINT whose first byte is `first`, or `nil` for `0x00`.
  public static func vintLength(_ first: UInt8) -> Int? {
    guard first != 0 else { return nil }
    return first.leadingZeroBitCount + 1
  }

  /// Decodes an element ID (marker bits kept, 1...4 bytes) at `offset`.
  public static func readID(_ bytes: [UInt8], at offset: Int) -> (id: UInt32, length: Int)? {
    guard offset < bytes.count, let len = vintLength(bytes[offset]), len <= 4,
      offset + len <= bytes.count
    else { return nil }
    var v: UInt32 = 0
    for i in 0..<len { v = v << 8 | UInt32(bytes[offset + i]) }
    return (v, len)
  }

  /// Decodes an unsigned VINT (marker removed) at `offset`. All-ones values decode to
  /// `unknownSize` when `allowUnknown` is set (element data sizes, incl. `0x01FFFFFFFFFFFFFF`).
  public static func readVINT(_ bytes: [UInt8], at offset: Int, allowUnknown: Bool = true) -> (
    value: UInt64, length: Int
  )? {
    guard offset < bytes.count, let len = vintLength(bytes[offset]), offset + len <= bytes.count
    else { return nil }
    let mask: UInt8 = len == 8 ? 0 : UInt8(0xFF >> len)
    var v = UInt64(bytes[offset] & mask)
    var allOnes = (bytes[offset] & mask) == mask
    for i in 1..<len {
      v = v << 8 | UInt64(bytes[offset + i])
      if bytes[offset + i] != 0xFF { allOnes = false }
    }
    if allowUnknown && allOnes { return (unknownSize, len) }
    return (v, len)
  }

  /// Signed VINT used by EBML lacing (value minus `2^(7n-1) - 1`).
  public static func readSignedVINT(_ bytes: [UInt8], at offset: Int) -> (
    value: Int64, length: Int
  )? {
    guard let (raw, len) = readVINT(bytes, at: offset, allowUnknown: false) else { return nil }
    let bias = (Int64(1) << (7 * len - 1)) - 1
    return (Int64(raw) - bias, len)
  }

  static func uint(_ bytes: [UInt8]) -> UInt64 {
    bytes.prefix(8).reduce(0) { $0 << 8 | UInt64($1) }
  }

  static func int(_ bytes: [UInt8]) -> Int64 {
    guard let first = bytes.first else { return 0 }
    var v: Int64 = first & 0x80 != 0 ? -1 : 0
    for b in bytes.prefix(8) { v = v << 8 | Int64(b) }
    return v
  }

  static func float(_ bytes: [UInt8]) -> Double {
    switch bytes.count {
    case 4: return Double(Float(bitPattern: UInt32(truncatingIfNeeded: uint(bytes))))
    case 8: return Double(bitPattern: uint(bytes))
    default: return 0
    }
  }

  static func string(_ bytes: [UInt8]) -> String {
    let trimmed = bytes.prefix { $0 != 0 }
    return String(decoding: trimmed, as: UTF8.self)
  }
}

/// Matroska element IDs used by the demuxer.
enum MKVID {
  static let ebml: UInt32 = 0x1A45_DFA3
  static let docType: UInt32 = 0x4282
  static let segment: UInt32 = 0x1853_8067
  static let seekHead: UInt32 = 0x114D_9B74
  static let info: UInt32 = 0x1549_A966
  static let timecodeScale: UInt32 = 0x2AD7B1
  static let duration: UInt32 = 0x4489
  static let tracks: UInt32 = 0x1654_AE6B
  static let trackEntry: UInt32 = 0xAE
  static let trackNumber: UInt32 = 0xD7
  static let trackType: UInt32 = 0x83
  static let flagEnabled: UInt32 = 0xB9
  static let flagDefault: UInt32 = 0x88
  static let codecID: UInt32 = 0x86
  static let codecPrivate: UInt32 = 0x63A2
  static let defaultDuration: UInt32 = 0x23E383
  static let codecDelay: UInt32 = 0x56AA
  static let seekPreRoll: UInt32 = 0x56BB
  static let language: UInt32 = 0x22B59C
  static let languageBCP47: UInt32 = 0x22B59D
  static let name: UInt32 = 0x536E
  static let video: UInt32 = 0xE0
  static let pixelWidth: UInt32 = 0xB0
  static let pixelHeight: UInt32 = 0xBA
  static let displayWidth: UInt32 = 0x54B0
  static let displayHeight: UInt32 = 0x54BA
  static let audio: UInt32 = 0xE1
  static let samplingFrequency: UInt32 = 0xB5
  static let outputSamplingFrequency: UInt32 = 0x78B5
  static let channels: UInt32 = 0x9F
  static let bitDepth: UInt32 = 0x6264
  static let contentEncodings: UInt32 = 0x6D80
  static let contentEncoding: UInt32 = 0x6240
  static let contentCompression: UInt32 = 0x5034
  static let contentCompAlgo: UInt32 = 0x4254
  static let contentCompSettings: UInt32 = 0x4255
  static let contentEncryption: UInt32 = 0x5035
  static let cluster: UInt32 = 0x1F43_B675
  static let timecode: UInt32 = 0xE7
  static let simpleBlock: UInt32 = 0xA3
  static let blockGroup: UInt32 = 0xA0
  static let block: UInt32 = 0xA1
  static let blockDuration: UInt32 = 0x9B
  static let referenceBlock: UInt32 = 0xFB
  static let cues: UInt32 = 0x1C53_BB6B
  static let attachments: UInt32 = 0x1941_A469
  static let chapters: UInt32 = 0x1043_A770
  static let tags: UInt32 = 0x1254_C367

  /// Top-level (Segment children) IDs; any of them terminates an unknown-size `Cluster`.
  static let topLevel: Set<UInt32> = [
    ebml, segment, seekHead, info, tracks, cluster, cues, attachments, chapters, tags,
  ]
}

// MARK: - Buffered random-access file reader

/// Runs `body` in an autorelease pool where one exists (Darwin), so Foundation / AVFAudio
/// temporaries are released per iteration instead of piling up for a whole episode.
@inline(__always)
func withAutoreleasePool<T>(_ body: () throws -> T) rethrows -> T {
  #if canImport(ObjectiveC)
    return try autoreleasepool(invoking: body)
  #else
    return try body()
  #endif
}

/// Buffered big-endian reader over a file, positioned like a stream but able to seek freely.
///
/// The window is filled with `pread(2)` into one reused buffer: no `NSData` is created per
/// refill, so nothing is autoreleased while a 200+ MB episode streams through (a `FileHandle`
/// read per 1 MB window used to retain gigabytes until the thread's pool drained).
final class MKVFileReader {
  let handle: FileHandle
  let fileSize: Int64
  private let fd: Int32
  private var buffer: [UInt8] = []
  private var bufferStart: Int64 = 0
  private var bufferCount = 0
  private let window: Int
  var position: Int64 = 0

  init(url: URL, window: Int = 1 << 20) throws {
    guard let handle = FileHandle(forReadingAtPath: url.path) else {
      throw MatroskaError.io("cannot open \(url.lastPathComponent)")
    }
    self.handle = handle
    self.fd = handle.fileDescriptor
    let end = (try? handle.seekToEnd()) ?? 0
    self.fileSize = Int64(end)
    self.window = window
  }

  deinit { try? handle.close() }

  var isAtEnd: Bool { position >= fileSize }

  /// `pread`s exactly `count` bytes at `offset` into `dest` (fewer only at EOF / on error).
  private func readFully(_ dest: UnsafeMutableRawPointer, count: Int, at offset: Int64) -> Int {
    var got = 0
    while got < count {
      let n = pread(fd, dest + got, count - got, off_t(offset + Int64(got)))
      if n < 0 {
        if errno == EINTR { continue }
        break
      }
      if n == 0 { break }
      got += n
    }
    return got
  }

  /// Loads the window `[offset, offset + max(n, window))` (clamped to EOF) into the buffer.
  private func fill(at offset: Int64, count n: Int) -> Bool {
    guard offset >= 0, offset + Int64(n) <= fileSize else { return false }
    let want = Int(min(Int64(max(n, window)), fileSize - offset))
    if buffer.count < want { buffer = [UInt8](repeating: 0, count: want) }
    let got = buffer.withUnsafeMutableBytes { raw in
      readFully(raw.baseAddress!, count: want, at: offset)
    }
    bufferStart = offset
    bufferCount = got
    return got >= n
  }

  @inline(__always)
  private func isBuffered(_ offset: Int64, _ n: Int) -> Bool {
    offset >= bufferStart && offset + Int64(n) <= bufferStart + Int64(bufferCount)
  }

  /// Ensures `n` bytes starting at `position` are buffered; returns `false` at EOF.
  private func ensure(_ n: Int) -> Bool {
    if isBuffered(position, n) { return true }
    return fill(at: position, count: n)
  }

  func readBytes(_ n: Int) throws -> [UInt8] {
    guard n >= 0 else { throw MatroskaError.truncated }
    if n == 0 { return [] }
    if n > window {
      let data = try read(at: position, count: n)
      position += Int64(n)
      return [UInt8](data)
    }
    guard ensure(n) else { throw MatroskaError.truncated }
    let start = Int(position - bufferStart)
    position += Int64(n)
    return Array(buffer[start..<start + n])
  }

  func peekBytes(_ n: Int) -> [UInt8]? {
    guard ensure(n) else { return nil }
    let start = Int(position - bufferStart)
    return Array(buffer[start..<start + n])
  }

  func readByte() throws -> UInt8 {
    guard ensure(1) else { throw MatroskaError.truncated }
    let b = buffer[Int(position - bufferStart)]
    position += 1
    return b
  }

  /// Appends `count` bytes at an absolute offset to `out` without moving `position` (through
  /// the window when the range fits in it).
  func append(at offset: Int64, count: Int, to out: inout Data) throws {
    if count == 0 { return }
    guard offset >= 0, offset + Int64(count) <= fileSize else { throw MatroskaError.truncated }
    if count <= window {
      if !isBuffered(offset, count) {
        guard fill(at: offset, count: count) else { throw MatroskaError.truncated }
      }
      let s = Int(offset - bufferStart)
      buffer.withUnsafeBytes { raw in
        out.append(raw.baseAddress!.assumingMemoryBound(to: UInt8.self) + s, count: count)
      }
      return
    }
    let base = out.count
    out.count += count
    let got = out.withUnsafeMutableBytes { raw in
      readFully(raw.baseAddress! + base, count: count, at: offset)
    }
    guard got == count else {
      out.count = base
      throw MatroskaError.truncated
    }
  }

  /// Reads `count` bytes at an absolute offset without moving `position`.
  func read(at offset: Int64, count: Int) throws -> Data {
    var out = Data()
    out.reserveCapacity(count)
    try append(at: offset, count: count, to: &out)
    return out
  }

  /// Reads an element ID (1...4 bytes, marker kept).
  func readID() throws -> UInt32 {
    let first = try readByte()
    guard let len = EBML.vintLength(first), len <= 4 else {
      throw MatroskaError.unsupported("invalid element ID")
    }
    var v = UInt32(first)
    for _ in 1..<len { v = v << 8 | UInt32(try readByte()) }
    return v
  }

  /// Reads a VINT (marker removed); `EBML.unknownSize` for all-ones sizes.
  func readVINT(allowUnknown: Bool = true) throws -> UInt64 {
    let first = try readByte()
    guard let len = EBML.vintLength(first) else { throw MatroskaError.unsupported("invalid VINT") }
    if len == 1 {
      let v = UInt64(first & 0x7F)
      return allowUnknown && v == 0x7F ? EBML.unknownSize : v
    }
    var bytes = [first]
    for _ in 1..<len { bytes.append(try readByte()) }
    guard let (v, _) = EBML.readVINT(bytes, at: 0, allowUnknown: allowUnknown) else {
      throw MatroskaError.truncated
    }
    return v
  }
}

// MARK: - Demuxed model

/// One Matroska `TrackEntry`.
public struct MatroskaTrack: Equatable, Sendable {
  public enum Kind: Equatable, Sendable {
    case video, audio, subtitle, other
  }

  public var number: UInt64 = 0
  public var type: UInt64 = 0
  public var codecID: String = ""
  public var codecPrivate: Data = Data()
  /// Nanoseconds per frame (`DefaultDuration`), when present.
  public var defaultDuration: UInt64?
  public var codecDelay: UInt64 = 0
  public var seekPreRoll: UInt64 = 0
  /// ISO 639-2 language (`Language`, Matroska default `eng`).
  public var language: String = "eng"
  public var languageBCP47: String?
  public var name: String?
  public var isEnabled = true
  public var isDefault = true
  public var pixelWidth: Int = 0
  public var pixelHeight: Int = 0
  public var displayWidth: Int = 0
  public var displayHeight: Int = 0
  public var samplingFrequency: Double = 8000
  public var outputSamplingFrequency: Double?
  public var channels: Int = 1
  public var bitDepth: Int = 0
  /// `ContentCompAlgo == 3` header stripping: bytes prepended to every frame.
  public var strippedHeader: Data?
  /// zlib/bzlib/lzo compression or encryption: frames cannot be copied as-is.
  public var hasUnsupportedEncoding = false

  public init() {}

  public var kind: Kind {
    switch type {
    case 1: return .video
    case 2: return .audio
    case 0x11: return .subtitle
    default: return .other
    }
  }

  /// Effective audio sample rate (`OutputSamplingFrequency` for SBR/HE-AAC).
  public var sampleRate: Double { outputSamplingFrequency ?? samplingFrequency }

  /// Two-letter (when known) language code for sidecar names (`ja`, `en`, `zh`, `es`, …).
  public var sidecarLanguage: String {
    if let bcp = languageBCP47, !bcp.isEmpty, bcp.lowercased() != "und" { return bcp }
    let lower = language.lowercased()
    return MatroskaTrack.iso639_2to1[lower] ?? lower
  }

  static let iso639_2to1: [String: String] = [
    "jpn": "ja", "eng": "en", "chi": "zh", "zho": "zh", "kor": "ko", "fre": "fr", "fra": "fr",
    "ger": "de", "deu": "de", "ita": "it", "spa": "es", "por": "pt", "rus": "ru", "ara": "ar",
    "pol": "pl", "tur": "tr", "vie": "vi", "tha": "th", "ind": "id", "dut": "nl", "nld": "nl",
  ]
}

/// One (laced sub-)frame of a block: timing plus its byte range in the source file.
public struct MatroskaFrame: Equatable, Sendable {
  public let track: UInt64
  /// Presentation timestamp in nanoseconds.
  public var pts: Int64
  /// `BlockDuration` (or derived) in nanoseconds.
  public var duration: Int64?
  public let keyframe: Bool
  public let offset: Int64
  public let size: Int

  public init(track: UInt64, pts: Int64, duration: Int64?, keyframe: Bool, offset: Int64, size: Int)
  {
    self.track = track
    self.pts = pts
    self.duration = duration
    self.keyframe = keyframe
    self.offset = offset
    self.size = size
  }
}

/// A parsed Matroska file: tracks plus the frames of the requested tracks.
public struct MatroskaFile: Sendable {
  public var timecodeScale: UInt64 = 1_000_000
  /// Segment duration in nanoseconds (`Info/Duration`), when present.
  public var durationNanos: Int64?
  public var tracks: [MatroskaTrack] = []
  public var frames: [UInt64: [MatroskaFrame]] = [:]

  public func track(_ number: UInt64) -> MatroskaTrack? { tracks.first { $0.number == number } }
}

// MARK: - Block lacing

/// Splits a `Block`/`SimpleBlock` body into frame sizes (RFC 9559 §10.4 lacing).
public enum MatroskaLacing {
  /// `header` starts right after the block's flags byte; `payloadSize` is the number of bytes
  /// from there to the end of the block. Returns per-frame sizes and the lace header length.
  public static func frameSizes(lacing: Int, header: [UInt8], payloadSize: Int) throws -> (
    sizes: [Int], headerLength: Int
  ) {
    if lacing == 0 { return ([payloadSize], 0) }
    guard let countByte = header.first else { throw MatroskaError.truncated }
    let count = Int(countByte) + 1
    var p = 1
    var sizes: [Int] = []
    switch lacing {
    case 1:  // Xiph
      for _ in 0..<(count - 1) {
        var size = 0
        while true {
          guard p < header.count else { throw MatroskaError.truncated }
          let b = header[p]
          p += 1
          size += Int(b)
          if b != 0xFF { break }
        }
        sizes.append(size)
      }
    case 3:  // EBML
      if count > 1 {
        guard let (first, len) = EBML.readVINT(header, at: p, allowUnknown: false) else {
          throw MatroskaError.truncated
        }
        p += len
        var prev = Int64(first)
        sizes.append(Int(first))
        for _ in 0..<(count - 2) {
          guard let (delta, dl) = EBML.readSignedVINT(header, at: p) else {
            throw MatroskaError.truncated
          }
          p += dl
          prev += delta
          guard prev >= 0 else { throw MatroskaError.unsupported("negative EBML lace size") }
          sizes.append(Int(prev))
        }
      }
    case 2:  // fixed-size
      let body = payloadSize - p
      guard body >= 0, body % count == 0 else {
        throw MatroskaError.unsupported("fixed lacing size mismatch")
      }
      return (Array(repeating: body / count, count: count), p)
    default:
      throw MatroskaError.unsupported("lacing \(lacing)")
    }
    let used = sizes.reduce(0, +)
    let last = payloadSize - p - used
    guard last >= 0 else { throw MatroskaError.truncated }
    sizes.append(last)
    return (sizes, p)
  }
}

// MARK: - Demuxer

/// Streaming Matroska demuxer. Frame payloads are not loaded; frames record their file offsets.
public enum MatroskaDemuxer {
  /// Parses `url`, collecting frames only for tracks accepted by `collect`.
  public static func parse(
    _ url: URL, collect: (MatroskaTrack) -> Bool = { _ in true }
  ) throws -> MatroskaFile {
    let r = try MKVFileReader(url: url)
    var file = MatroskaFile()
    // EBML header.
    guard try r.readID() == MKVID.ebml else { throw MatroskaError.notMatroska }
    let headerSize = try r.readVINT()
    guard headerSize != EBML.unknownSize else { throw MatroskaError.notMatroska }
    let headerEnd = r.position + Int64(headerSize)
    var docType = "matroska"
    while r.position < headerEnd {
      let id = try r.readID()
      let size = try r.readVINT()
      if id == MKVID.docType {
        docType = EBML.string(try r.readBytes(Int(size)))
      } else {
        r.position += Int64(size)
      }
    }
    r.position = headerEnd
    guard docType == "matroska" || docType == "webm" else { throw MatroskaError.notMatroska }

    // Segment.
    var segmentEnd = r.fileSize
    while !r.isAtEnd {
      let id = try r.readID()
      let size = try r.readVINT()
      if id == MKVID.segment {
        if size != EBML.unknownSize { segmentEnd = min(r.fileSize, r.position + Int64(size)) }
        break
      }
      guard size != EBML.unknownSize else { throw MatroskaError.notMatroska }
      r.position += Int64(size)
    }
    var collected: Set<UInt64> = []
    var tracksParsed = false
    while r.position < segmentEnd {
      guard r.peekBytes(2) != nil else { break }
      let id: UInt32
      let size: UInt64
      do {
        id = try r.readID()
        size = try r.readVINT()
      } catch {
        break  // trailing garbage / truncated tail
      }
      let start = r.position
      switch id {
      case MKVID.info:
        guard size != EBML.unknownSize else { throw MatroskaError.unsupported("unknown-size Info") }
        try parseInfo(r, end: start + Int64(size), into: &file)
        r.position = start + Int64(size)
      case MKVID.tracks:
        guard size != EBML.unknownSize else {
          throw MatroskaError.unsupported("unknown-size Tracks")
        }
        file.tracks = try parseTracks(r, end: start + Int64(size))
        collected = Set(file.tracks.filter(collect).map(\.number))
        for n in collected { file.frames[n] = [] }
        tracksParsed = true
        r.position = start + Int64(size)
      case MKVID.cluster:
        guard tracksParsed else { throw MatroskaError.unsupported("Cluster before Tracks") }
        let end = size == EBML.unknownSize ? segmentEnd : min(segmentEnd, start + Int64(size))
        try parseCluster(r, end: end, file: &file, collected: collected)
        if size != EBML.unknownSize { r.position = end }
      default:
        guard size != EBML.unknownSize else {
          throw MatroskaError.unsupported(String(format: "unknown-size element 0x%X", id))
        }
        r.position = start + Int64(size)
      }
    }
    guard tracksParsed else { throw MatroskaError.notMatroska }
    // Fill missing frame durations from the next frame (per track).
    for (n, frames) in file.frames where !frames.isEmpty {
      file.frames[n] = fillDurations(frames, defaultDuration: file.track(n)?.defaultDuration)
    }
    return file
  }

  private static func fillDurations(_ frames: [MatroskaFrame], defaultDuration: UInt64?)
    -> [MatroskaFrame]
  {
    var out = frames
    if let d = defaultDuration, d > 0 {
      for i in out.indices where out[i].duration == nil { out[i].duration = Int64(d) }
    }
    return out
  }

  private static func children(
    _ r: MKVFileReader, end: Int64, _ body: (UInt32, Int64, Int64) throws -> Void
  ) throws {
    while r.position < end {
      let id = try r.readID()
      let size = try r.readVINT()
      guard size != EBML.unknownSize else { throw MatroskaError.unsupported("unknown-size child") }
      let start = r.position
      let childEnd = start + Int64(size)
      guard childEnd <= end else { throw MatroskaError.truncated }
      try body(id, start, childEnd)
      r.position = childEnd
    }
  }

  private static func payload(_ r: MKVFileReader, _ start: Int64, _ end: Int64) throws -> [UInt8] {
    r.position = start
    return try r.readBytes(Int(end - start))
  }

  private static func parseInfo(_ r: MKVFileReader, end: Int64, into file: inout MatroskaFile)
    throws
  {
    var durationTicks: Double?
    try children(r, end: end) { id, s, e in
      switch id {
      case MKVID.timecodeScale: file.timecodeScale = max(1, EBML.uint(try payload(r, s, e)))
      case MKVID.duration: durationTicks = EBML.float(try payload(r, s, e))
      default: break
      }
    }
    if let d = durationTicks, d.isFinite, d > 0 {
      file.durationNanos = Int64(d * Double(file.timecodeScale))
    }
  }

  private static func parseTracks(_ r: MKVFileReader, end: Int64) throws -> [MatroskaTrack] {
    var tracks: [MatroskaTrack] = []
    try children(r, end: end) { id, s, e in
      guard id == MKVID.trackEntry else { return }
      var t = MatroskaTrack()
      try children(r, end: e) { id, s, e in
        switch id {
        case MKVID.trackNumber: t.number = EBML.uint(try payload(r, s, e))
        case MKVID.trackType: t.type = EBML.uint(try payload(r, s, e))
        case MKVID.flagEnabled: t.isEnabled = EBML.uint(try payload(r, s, e)) != 0
        case MKVID.flagDefault: t.isDefault = EBML.uint(try payload(r, s, e)) != 0
        case MKVID.codecID: t.codecID = EBML.string(try payload(r, s, e))
        case MKVID.codecPrivate: t.codecPrivate = Data(try payload(r, s, e))
        case MKVID.defaultDuration: t.defaultDuration = EBML.uint(try payload(r, s, e))
        case MKVID.codecDelay: t.codecDelay = EBML.uint(try payload(r, s, e))
        case MKVID.seekPreRoll: t.seekPreRoll = EBML.uint(try payload(r, s, e))
        case MKVID.language: t.language = EBML.string(try payload(r, s, e))
        case MKVID.languageBCP47: t.languageBCP47 = EBML.string(try payload(r, s, e))
        case MKVID.name: t.name = EBML.string(try payload(r, s, e))
        case MKVID.video:
          try children(r, end: e) { id, s, e in
            switch id {
            case MKVID.pixelWidth: t.pixelWidth = Int(EBML.uint(try payload(r, s, e)))
            case MKVID.pixelHeight: t.pixelHeight = Int(EBML.uint(try payload(r, s, e)))
            case MKVID.displayWidth: t.displayWidth = Int(EBML.uint(try payload(r, s, e)))
            case MKVID.displayHeight: t.displayHeight = Int(EBML.uint(try payload(r, s, e)))
            default: break
            }
          }
        case MKVID.audio:
          try children(r, end: e) { id, s, e in
            switch id {
            case MKVID.samplingFrequency: t.samplingFrequency = EBML.float(try payload(r, s, e))
            case MKVID.outputSamplingFrequency:
              t.outputSamplingFrequency = EBML.float(try payload(r, s, e))
            case MKVID.channels: t.channels = Int(EBML.uint(try payload(r, s, e)))
            case MKVID.bitDepth: t.bitDepth = Int(EBML.uint(try payload(r, s, e)))
            default: break
            }
          }
        case MKVID.contentEncodings:
          try children(r, end: e) { id, s, e in
            guard id == MKVID.contentEncoding else { return }
            try children(r, end: e) { id, s, e in
              switch id {
              case MKVID.contentCompression:
                var algo: UInt64 = 0
                var settings = Data()
                try children(r, end: e) { id, s, e in
                  if id == MKVID.contentCompAlgo { algo = EBML.uint(try payload(r, s, e)) }
                  if id == MKVID.contentCompSettings { settings = Data(try payload(r, s, e)) }
                }
                if algo == 3 {
                  t.strippedHeader = (t.strippedHeader ?? Data()) + settings
                } else {
                  t.hasUnsupportedEncoding = true
                }
              case MKVID.contentEncryption:
                t.hasUnsupportedEncoding = true
              default: break
              }
            }
          }
        default: break
        }
      }
      if t.number != 0 { tracks.append(t) }
    }
    return tracks
  }

  private static func parseCluster(
    _ r: MKVFileReader, end: Int64, file: inout MatroskaFile, collected: Set<UInt64>
  ) throws {
    var clusterTimecode: Int64 = 0
    let scale = Int64(file.timecodeScale)
    while r.position < end {
      // Unknown-size clusters end at the next top-level element.
      guard let peek = r.peekBytes(1), let idLen = EBML.vintLength(peek[0]), idLen <= 4,
        let idBytes = r.peekBytes(idLen), let (peekID, _) = EBML.readID(idBytes, at: 0)
      else { return }
      if MKVID.topLevel.contains(peekID) { return }
      let id = try r.readID()
      let size = try r.readVINT()
      guard size != EBML.unknownSize else {
        throw MatroskaError.unsupported("unknown-size cluster child")
      }
      let start = r.position
      let childEnd = start + Int64(size)
      guard childEnd <= r.fileSize else {
        // Truncated tail (partially downloaded file): stop gracefully.
        r.position = r.fileSize
        return
      }
      switch id {
      case MKVID.timecode:
        clusterTimecode = Int64(EBML.uint(try r.readBytes(Int(size))))
      case MKVID.simpleBlock:
        try parseBlock(
          r, start: start, end: childEnd, simple: true, hasReference: false, duration: nil,
          clusterTimecode: clusterTimecode, scale: scale, file: &file, collected: collected)
      case MKVID.blockGroup:
        var blockRange: (Int64, Int64)?
        var duration: Int64?
        var hasReference = false
        try children(r, end: childEnd) { id, s, e in
          switch id {
          case MKVID.block: blockRange = (s, e)
          case MKVID.blockDuration: duration = Int64(EBML.uint(try payload(r, s, e)))
          case MKVID.referenceBlock: hasReference = true
          default: break
          }
        }
        if let (s, e) = blockRange {
          try parseBlock(
            r, start: s, end: e, simple: false, hasReference: hasReference,
            duration: duration.map { $0 * scale }, clusterTimecode: clusterTimecode, scale: scale,
            file: &file, collected: collected)
        }
      default: break
      }
      r.position = childEnd
    }
  }

  private static func parseBlock(
    _ r: MKVFileReader, start: Int64, end: Int64, simple: Bool, hasReference: Bool,
    duration: Int64?, clusterTimecode: Int64, scale: Int64, file: inout MatroskaFile,
    collected: Set<UInt64>
  ) throws {
    r.position = start
    let track = try r.readVINT(allowUnknown: false)
    guard collected.contains(track) else { return }
    let tc = try r.readBytes(2)
    let relative = Int64(Int16(bitPattern: UInt16(tc[0]) << 8 | UInt16(tc[1])))
    let flags = try r.readByte()
    let keyframe = simple ? (flags & 0x80) != 0 : !hasReference
    let lacing = Int((flags >> 1) & 0x03)
    let payloadStart = r.position
    let payloadSize = Int(end - payloadStart)
    var sizes = [payloadSize]
    var headerLength = 0
    if lacing != 0 {
      var header = r.peekBytes(min(payloadSize, 8 * 256 + 2))
      if header == nil { header = try r.readBytes(payloadSize) }
      (sizes, headerLength) = try MatroskaLacing.frameSizes(
        lacing: lacing, header: header ?? [], payloadSize: payloadSize)
    }
    let pts = (clusterTimecode + relative) * scale
    let def = file.track(track)?.defaultDuration.map { Int64($0) }
    var offset = payloadStart + Int64(headerLength)
    for (i, size) in sizes.enumerated() {
      let framePTS = pts + (def ?? 0) * Int64(i)
      let frameDuration: Int64? =
        sizes.count == 1 ? (duration ?? def) : (def ?? duration.map { $0 / Int64(sizes.count) })
      file.frames[track, default: []].append(
        MatroskaFrame(
          track: track, pts: framePTS, duration: frameDuration, keyframe: keyframe,
          offset: offset, size: size))
      offset += Int64(size)
    }
  }
}

// MARK: - Opus helpers

public enum OpusPacket {
  /// Samples (at 48 kHz) in one Opus packet, from its TOC byte (RFC 6716 §3.1).
  public static func sampleCount(_ packet: [UInt8]) -> Int {
    guard let toc = packet.first else { return 0 }
    let config = Int(toc >> 3)
    let frameSize: Int
    switch config {
    case 0...11: frameSize = [480, 960, 1920, 2880][config % 4]
    case 12...15: frameSize = [480, 960][config % 2]
    default: frameSize = [120, 240, 480, 960][config % 4]
    }
    let frames: Int
    switch toc & 0x03 {
    case 0: frames = 1
    case 1, 2: frames = 2
    default: frames = packet.count > 1 ? Int(packet[1] & 0x3F) : 0
    }
    return frameSize * frames
  }

  /// `dOps` box payload from a Matroska `OpusHead` CodecPrivate (little-endian → big-endian).
  public static func dOps(fromOpusHead head: Data) -> Data? {
    let b = [UInt8](head)
    guard b.count >= 19, String(decoding: b[0..<8], as: UTF8.self) == "OpusHead" else {
      return nil
    }
    var out = MP4Bytes()
    out.u8(0)  // Version
    out.u8(b[9])  // OutputChannelCount
    out.u16(UInt16(b[10]) | UInt16(b[11]) << 8)  // PreSkip
    out.u32(UInt32(b[12]) | UInt32(b[13]) << 8 | UInt32(b[14]) << 16 | UInt32(b[15]) << 24)
    out.u16(UInt16(b[16]) | UInt16(b[17]) << 8)  // OutputGain
    out.u8(b[18])  // ChannelMappingFamily
    if b[18] != 0, b.count >= 21 + Int(b[9]) {
      out.bytes(b[19..<(21 + Int(b[9]))])  // StreamCount, CoupledCount, ChannelMapping
    }
    return out.data
  }

  public static func preSkip(fromOpusHead head: Data) -> Int {
    let b = [UInt8](head)
    guard b.count >= 12 else { return 0 }
    return Int(b[10]) | Int(b[11]) << 8
  }
}

// MARK: - MP4 box writing

/// Big-endian byte builder for ISO BMFF boxes.
public struct MP4Bytes {
  public var data = Data()

  public init() {}

  public mutating func u8(_ v: UInt8) { data.append(v) }
  public mutating func u16(_ v: UInt16) {
    data.append(contentsOf: [UInt8(v >> 8), UInt8(v & 0xFF)])
  }
  public mutating func u24(_ v: UInt32) {
    data.append(contentsOf: [UInt8((v >> 16) & 0xFF), UInt8((v >> 8) & 0xFF), UInt8(v & 0xFF)])
  }
  public mutating func u32(_ v: UInt32) {
    data.append(contentsOf: [
      UInt8(v >> 24), UInt8((v >> 16) & 0xFF), UInt8((v >> 8) & 0xFF), UInt8(v & 0xFF),
    ])
  }
  public mutating func u64(_ v: UInt64) {
    u32(UInt32(v >> 32))
    u32(UInt32(v & 0xFFFF_FFFF))
  }
  public mutating func i16(_ v: Int16) { u16(UInt16(bitPattern: v)) }
  public mutating func i32(_ v: Int32) { u32(UInt32(bitPattern: v)) }
  public mutating func fourCC(_ s: String) { data.append(contentsOf: Array(s.utf8.prefix(4))) }
  public mutating func bytes<S: Sequence>(_ b: S) where S.Element == UInt8 {
    data.append(contentsOf: b)
  }
  public mutating func zeros(_ n: Int) { data.append(contentsOf: [UInt8](repeating: 0, count: n)) }

  public static func box(_ type: String, _ children: Data...) -> Data {
    let body = children.reduce(Data(), +)
    var b = MP4Bytes()
    b.u32(UInt32(8 + body.count))
    b.fourCC(type)
    b.data.append(body)
    return b.data
  }

  public static func fullBox(_ type: String, version: UInt8, flags: UInt32, _ body: Data) -> Data {
    var b = MP4Bytes()
    b.u8(version)
    b.u24(flags)
    b.data.append(body)
    return box(type, b.data)
  }
}

/// Sample-entry / codec-configuration helpers.
public enum MP4Codec {
  /// `hvcC` with `array_completeness = 1` on every NAL array (required by `hvc1` on Apple).
  public static func hvcCWithCompleteArrays(_ hvcC: Data) -> Data {
    var b = [UInt8](hvcC)
    guard b.count >= 23 else { return hvcC }
    let numArrays = Int(b[22])
    var p = 23
    for _ in 0..<numArrays {
      guard p + 3 <= b.count else { break }
      b[p] |= 0x80
      let numNalus = Int(b[p + 1]) << 8 | Int(b[p + 2])
      p += 3
      for _ in 0..<numNalus {
        guard p + 2 <= b.count else { break }
        let len = Int(b[p]) << 8 | Int(b[p + 1])
        p += 2 + len
      }
    }
    return Data(b)
  }

  static func visualSampleEntry(_ fourCC: String, width: Int, height: Int, config: Data) -> Data {
    var b = MP4Bytes()
    b.zeros(6)
    b.u16(1)  // data_reference_index
    b.u16(0)
    b.u16(0)
    b.zeros(12)
    b.u16(UInt16(clamping: width))
    b.u16(UInt16(clamping: height))
    b.u32(0x0048_0000)  // 72 dpi
    b.u32(0x0048_0000)
    b.u32(0)
    b.u16(1)  // frame_count
    var name = [UInt8](repeating: 0, count: 32)
    let label = Array("Kotori".utf8)
    name[0] = UInt8(label.count)
    for (i, c) in label.enumerated() { name[1 + i] = c }
    b.bytes(name)
    b.u16(0x0018)
    b.i16(-1)
    b.data.append(config)
    return MP4Bytes.box(fourCC, b.data)
  }

  static func audioSampleEntry(_ fourCC: String, channels: Int, sampleRate: Int, config: Data)
    -> Data
  {
    var b = MP4Bytes()
    b.zeros(6)
    b.u16(1)
    b.zeros(8)
    b.u16(UInt16(clamping: channels))
    b.u16(16)
    b.u16(0)
    b.u16(0)
    b.u32(UInt32(clamping: min(sampleRate, 65535)) << 16)
    b.data.append(config)
    return MP4Bytes.box(fourCC, b.data)
  }

  private static func descriptor(_ tag: UInt8, _ body: Data) -> Data {
    var b = MP4Bytes()
    b.u8(tag)
    let n = body.count
    b.bytes([
      UInt8(0x80 | (n >> 21) & 0x7F), UInt8(0x80 | (n >> 14) & 0x7F), UInt8(0x80 | (n >> 7) & 0x7F),
      UInt8(n & 0x7F),
    ])
    b.data.append(body)
    return b.data
  }

  /// `esds` for MPEG-4 audio (`objectType` 0x40 AAC, 0x6B MP3).
  static func esds(objectType: UInt8, decoderSpecificInfo: Data?, bitrate: UInt32) -> Data {
    var dcd = MP4Bytes()
    dcd.u8(objectType)
    dcd.u8(0x15)  // streamType audio (5) << 2 | 1
    dcd.u24(0)
    dcd.u32(bitrate)
    dcd.u32(bitrate)
    var dcdData = dcd.data
    if let dsi = decoderSpecificInfo, !dsi.isEmpty { dcdData.append(descriptor(0x05, dsi)) }
    var es = MP4Bytes()
    es.u16(0)  // ES_ID
    es.u8(0)
    es.data.append(descriptor(0x04, dcdData))
    es.data.append(descriptor(0x06, Data([0x02])))
    return MP4Bytes.fullBox("esds", version: 0, flags: 0, descriptor(0x03, es.data))
  }

  /// AAC-LC `AudioSpecificConfig` (2 bytes).
  public static func aacAudioSpecificConfig(sampleRate: Int, channels: Int) -> Data {
    let rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000]
    let index = rates.firstIndex(of: sampleRate) ?? 3
    let v = UInt16(2) << 11 | UInt16(index) << 7 | UInt16(min(channels, 7)) << 3
    return Data([UInt8(v >> 8), UInt8(v & 0xFF)])
  }
}

/// Packed ISO-639-2/T language for `mdhd`.
func mp4Language(_ code: String) -> UInt16 {
  let letters = Array(code.lowercased().utf8)
  guard letters.count == 3, letters.allSatisfy({ $0 >= 0x61 && $0 <= 0x7A }) else {
    return mp4Language("und")
  }
  return letters.reduce(UInt16(0)) { $0 << 5 | UInt16($1 - 0x60) }
}

// MARK: - Timing

/// Decode/composition timing for a B-frame video track whose source only carries PTS.
public struct MP4VideoTiming: Equatable, Sendable {
  /// `stts` sample deltas (decode order), all `>= 1`.
  public let sampleDeltas: [UInt32]
  /// Version-0 `ctts` offsets (all `>= 0`).
  public let compositionOffsets: [UInt32]
  /// `shift` applied so offsets are non-negative (= `elst` `media_time`).
  public let shift: Int64
  /// Earliest presentation time (ticks).
  public let minPTS: Int64
  /// Presentation span: `max(PTS + duration) - minPTS` (ticks).
  public let presentationDuration: Int64

  /// `pts` are decode-ordered presentation timestamps in ticks. DTS is the sorted PTS sequence
  /// (forced strictly increasing), CTS offsets are `PTS - DTS + shift`.
  public init(pts: [Int64], lastDuration: Int64) {
    let n = pts.count
    guard n > 0 else {
      sampleDeltas = []
      compositionOffsets = []
      shift = 0
      minPTS = 0
      presentationDuration = 0
      return
    }
    let sorted = pts.sorted()
    var dts = [Int64](repeating: 0, count: n)
    for i in 0..<n {
      dts[i] = i == 0 ? sorted[0] : max(sorted[i], dts[i - 1] + 1)
    }
    let lastDelta = max(1, lastDuration)
    var deltas = [UInt32](repeating: 0, count: n)
    for i in 0..<n {
      let d = i + 1 < n ? dts[i + 1] - dts[i] : lastDelta
      deltas[i] = UInt32(clamping: max(1, d))
    }
    var minOffset: Int64 = 0
    for i in 0..<n { minOffset = min(minOffset, pts[i] - dts[i]) }
    let shift = max(0, -minOffset)
    compositionOffsets = (0..<n).map { UInt32(clamping: pts[$0] - dts[$0] + shift) }
    sampleDeltas = deltas
    self.shift = shift
    self.minPTS = sorted[0]
    let maxEnd = pts.max()! + lastDelta
    presentationDuration = max(1, maxEnd - sorted[0])
  }
}

// MARK: - MP4 muxer

/// Where a sample's bytes live (one of the muxer's source files) plus an optional prefix.
struct MP4SampleRef {
  var file: Int
  var offset: Int64
  var size: Int
}

/// One output track for `MP4Muxer`.
struct MP4TrackSpec {
  enum Handler { case video, audio }
  var handler: Handler
  var timescale: UInt32
  var sampleEntry: Data
  var language: String
  var width = 0
  var height = 0
  var samples: [MP4SampleRef] = []
  var deltas: [UInt32] = []
  var compositionOffsets: [UInt32]?
  /// 1-based sync sample numbers; `nil` when every sample is a sync sample.
  var syncSamples: [UInt32]?
  /// Bytes prepended to every sample (Matroska header stripping).
  var samplePrefix = Data()
  /// Edit list: optional leading empty edit (movie timescale), media start, segment duration.
  var emptyEdit: Int64 = 0
  var mediaTime: Int64 = 0
  var segmentDuration: Int64 = 0  // movie timescale
  var bitrate: UInt32 = 0
}

/// Writes a progressive (`moov` before `mdat`, interleaved ~0.5 s chunks) MP4.
final class MP4Muxer {
  static let movieTimescale: UInt32 = 1000
  private let sources: [MKVFileReader]
  private var tracks: [MP4TrackSpec]

  init(tracks: [MP4TrackSpec], sources: [MKVFileReader]) {
    self.tracks = tracks
    self.sources = sources
  }

  private struct Chunk {
    let track: Int
    let first: Int
    let count: Int
    var offset: Int64 = 0
  }

  /// Interleaves chunks of ~`seconds` across tracks in decode-time order.
  private func planChunks(seconds: Double = 0.5) -> [Chunk] {
    var cursors = [Int](repeating: 0, count: tracks.count)
    var times = [Double](repeating: 0, count: tracks.count)
    var chunks: [Chunk] = []
    while true {
      var pick = -1
      for t in tracks.indices where cursors[t] < tracks[t].samples.count {
        if pick < 0 || times[t] < times[pick] { pick = t }
      }
      if pick < 0 { break }
      let tr = tracks[pick]
      let start = cursors[pick]
      let limit = times[pick] + seconds
      var i = start
      var t = times[pick]
      while i < tr.samples.count, t < limit || i == start {
        t += Double(tr.deltas[i]) / Double(tr.timescale)
        i += 1
        if i - start >= 1024 { break }
      }
      chunks.append(Chunk(track: pick, first: start, count: i - start))
      cursors[pick] = i
      times[pick] = t
    }
    return chunks
  }

  func write(to url: URL) throws {
    var chunks = planChunks()
    var mdatPayload: Int64 = 0
    for tr in tracks {
      for s in tr.samples { mdatPayload += Int64(s.size + tr.samplePrefix.count) }
    }
    let largeMdat = mdatPayload + 16 > Int64(UInt32.max)
    let mdatHeader: Int64 = largeMdat ? 16 : 8
    let ftyp = ftypBox()
    // moov size does not depend on offset values, only on stco vs co64.
    let useCo64 = Int64(ftyp.count) + mdatHeader + mdatPayload + 4_000_000 > Int64(UInt32.max)
    let probe = moovBox(chunks: chunks, co64: useCo64)
    var offset = Int64(ftyp.count + probe.count) + mdatHeader
    for i in chunks.indices {
      chunks[i].offset = offset
      let tr = tracks[chunks[i].track]
      for s in chunks[i].first..<(chunks[i].first + chunks[i].count) {
        offset += Int64(tr.samples[s].size + tr.samplePrefix.count)
      }
    }
    let moov = moovBox(chunks: chunks, co64: useCo64)
    precondition(moov.count == probe.count)

    guard FileManager.default.createFile(atPath: url.path, contents: nil),
      let out = FileHandle(forWritingAtPath: url.path)
    else {
      throw MatroskaError.io("cannot create \(url.lastPathComponent)")
    }
    defer { try? out.close() }
    var pending = Data()
    pending.reserveCapacity(1 << 20)
    func flush() throws {
      if !pending.isEmpty {
        try out.write(contentsOf: pending)
        pending.removeAll(keepingCapacity: true)
      }
    }
    pending.append(ftyp)
    pending.append(moov)
    var header = MP4Bytes()
    if largeMdat {
      header.u32(1)
      header.fourCC("mdat")
      header.u64(UInt64(mdatPayload + 16))
    } else {
      header.u32(UInt32(mdatPayload + 8))
      header.fourCC("mdat")
    }
    pending.append(header.data)
    for chunk in chunks {
      try withAutoreleasePool {
        let tr = tracks[chunk.track]
        for s in chunk.first..<(chunk.first + chunk.count) {
          let ref = tr.samples[s]
          if !tr.samplePrefix.isEmpty { pending.append(tr.samplePrefix) }
          try sources[ref.file].append(at: ref.offset, count: ref.size, to: &pending)
          if pending.count >= 1 << 20 { try flush() }
        }
      }
    }
    try withAutoreleasePool { try flush() }
  }

  private func ftypBox() -> Data {
    var b = MP4Bytes()
    b.fourCC("isom")
    b.u32(0x200)
    for brand in ["isom", "iso2", "mp41"] { b.fourCC(brand) }
    return MP4Bytes.box("ftyp", b.data)
  }

  private func trackDurationMovie(_ t: MP4TrackSpec) -> Int64 { t.emptyEdit + t.segmentDuration }

  private func moovBox(chunks: [Chunk], co64: Bool) -> Data {
    let duration = tracks.map(trackDurationMovie).max() ?? 0
    var mvhd = MP4Bytes()
    mvhd.u32(0)
    mvhd.u32(0)
    mvhd.u32(MP4Muxer.movieTimescale)
    mvhd.u32(UInt32(clamping: duration))
    mvhd.u32(0x0001_0000)  // rate 1.0
    mvhd.u16(0x0100)  // volume 1.0
    mvhd.zeros(10)
    mvhd.bytes(identityMatrix())
    mvhd.zeros(24)
    mvhd.u32(UInt32(tracks.count + 1))
    var body = MP4Bytes.fullBox("mvhd", version: 0, flags: 0, mvhd.data)
    for (i, t) in tracks.enumerated() {
      body.append(
        trakBox(t, id: UInt32(i + 1), chunks: chunks.filter { $0.track == i }, co64: co64))
    }
    return MP4Bytes.box("moov", body)
  }

  private func identityMatrix() -> Data {
    var m = MP4Bytes()
    for v: UInt32 in [0x0001_0000, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000] { m.u32(v) }
    return m.data
  }

  private func trakBox(_ t: MP4TrackSpec, id: UInt32, chunks: [Chunk], co64: Bool) -> Data {
    var tkhd = MP4Bytes()
    tkhd.u32(0)
    tkhd.u32(0)
    tkhd.u32(id)
    tkhd.u32(0)
    tkhd.u32(UInt32(clamping: trackDurationMovie(t)))
    tkhd.zeros(8)
    tkhd.u16(0)  // layer
    tkhd.u16(t.handler == .audio ? 1 : 0)  // alternate_group
    tkhd.u16(t.handler == .audio ? 0x0100 : 0)
    tkhd.u16(0)
    tkhd.bytes(identityMatrix())
    tkhd.u32(UInt32(clamping: t.width) << 16)
    tkhd.u32(UInt32(clamping: t.height) << 16)
    let tkhdBox = MP4Bytes.fullBox("tkhd", version: 0, flags: 3, tkhd.data)

    var elst = MP4Bytes()
    let entries = (t.emptyEdit > 0 ? 1 : 0) + 1
    elst.u32(UInt32(entries))
    if t.emptyEdit > 0 {
      elst.u32(UInt32(clamping: t.emptyEdit))
      elst.i32(-1)
      elst.u32(0x0001_0000)
    }
    elst.u32(UInt32(clamping: t.segmentDuration))
    elst.i32(Int32(clamping: t.mediaTime))
    elst.u32(0x0001_0000)
    let edts = MP4Bytes.box("edts", MP4Bytes.fullBox("elst", version: 0, flags: 0, elst.data))

    let mediaDuration = t.deltas.reduce(Int64(0)) { $0 + Int64($1) }
    var mdhd = MP4Bytes()
    mdhd.u32(0)
    mdhd.u32(0)
    mdhd.u32(t.timescale)
    mdhd.u32(UInt32(clamping: mediaDuration))
    mdhd.u16(mp4Language(t.language))
    mdhd.u16(0)
    let mdhdBox = MP4Bytes.fullBox("mdhd", version: 0, flags: 0, mdhd.data)

    var hdlr = MP4Bytes()
    hdlr.u32(0)
    hdlr.fourCC(t.handler == .video ? "vide" : "soun")
    hdlr.zeros(12)
    hdlr.bytes(Array((t.handler == .video ? "VideoHandler" : "SoundHandler").utf8))
    hdlr.u8(0)
    let hdlrBox = MP4Bytes.fullBox("hdlr", version: 0, flags: 0, hdlr.data)

    let mediaHeader: Data
    if t.handler == .video {
      var v = MP4Bytes()
      v.zeros(8)
      mediaHeader = MP4Bytes.fullBox("vmhd", version: 0, flags: 1, v.data)
    } else {
      var s = MP4Bytes()
      s.zeros(4)
      mediaHeader = MP4Bytes.fullBox("smhd", version: 0, flags: 0, s.data)
    }
    var dref = MP4Bytes()
    dref.u32(1)
    dref.data.append(MP4Bytes.fullBox("url ", version: 0, flags: 1, Data()))
    let dinf = MP4Bytes.box("dinf", MP4Bytes.fullBox("dref", version: 0, flags: 0, dref.data))

    let stbl = stblBox(t, chunks: chunks, co64: co64)
    let minf = MP4Bytes.box("minf", mediaHeader, dinf, stbl)
    let mdia = MP4Bytes.box("mdia", mdhdBox, hdlrBox, minf)
    return MP4Bytes.box("trak", tkhdBox, edts, mdia)
  }

  private func stblBox(_ t: MP4TrackSpec, chunks: [Chunk], co64: Bool) -> Data {
    var stsd = MP4Bytes()
    stsd.u32(1)
    stsd.data.append(t.sampleEntry)
    var boxes = [MP4Bytes.fullBox("stsd", version: 0, flags: 0, stsd.data)]

    // stts (run-length).
    var runs: [(UInt32, UInt32)] = []
    for d in t.deltas {
      if let last = runs.last, last.1 == d {
        runs[runs.count - 1].0 += 1
      } else {
        runs.append((1, d))
      }
    }
    var stts = MP4Bytes()
    stts.u32(UInt32(runs.count))
    for (c, d) in runs {
      stts.u32(c)
      stts.u32(d)
    }
    boxes.append(MP4Bytes.fullBox("stts", version: 0, flags: 0, stts.data))

    if let offsets = t.compositionOffsets, offsets.contains(where: { $0 != 0 }) {
      var cruns: [(UInt32, UInt32)] = []
      for o in offsets {
        if let last = cruns.last, last.1 == o {
          cruns[cruns.count - 1].0 += 1
        } else {
          cruns.append((1, o))
        }
      }
      var ctts = MP4Bytes()
      ctts.u32(UInt32(cruns.count))
      for (c, o) in cruns {
        ctts.u32(c)
        ctts.u32(o)
      }
      boxes.append(MP4Bytes.fullBox("ctts", version: 0, flags: 0, ctts.data))
    }

    if let sync = t.syncSamples {
      var stss = MP4Bytes()
      stss.u32(UInt32(sync.count))
      for s in sync { stss.u32(s) }
      boxes.append(MP4Bytes.fullBox("stss", version: 0, flags: 0, stss.data))
    }

    var stsc = MP4Bytes()
    var stscEntries: [(UInt32, UInt32)] = []
    for (i, c) in chunks.enumerated() where stscEntries.last?.1 != UInt32(c.count) {
      stscEntries.append((UInt32(i + 1), UInt32(c.count)))
    }
    stsc.u32(UInt32(stscEntries.count))
    for (first, count) in stscEntries {
      stsc.u32(first)
      stsc.u32(count)
      stsc.u32(1)
    }
    boxes.append(MP4Bytes.fullBox("stsc", version: 0, flags: 0, stsc.data))

    var stsz = MP4Bytes()
    stsz.u32(0)
    stsz.u32(UInt32(t.samples.count))
    for s in t.samples { stsz.u32(UInt32(s.size + t.samplePrefix.count)) }
    boxes.append(MP4Bytes.fullBox("stsz", version: 0, flags: 0, stsz.data))

    var stco = MP4Bytes()
    stco.u32(UInt32(chunks.count))
    for c in chunks {
      if co64 { stco.u64(UInt64(c.offset)) } else { stco.u32(UInt32(clamping: c.offset)) }
    }
    boxes.append(MP4Bytes.fullBox(co64 ? "co64" : "stco", version: 0, flags: 0, stco.data))
    return MP4Bytes.box("stbl", boxes.reduce(Data(), +))
  }
}

// MARK: - Subtitles

/// Formats embedded Matroska text subtitle tracks as standalone `.ass` / `.srt` files.
public enum MatroskaSubtitleWriter {
  public struct Event: Equatable, Sendable {
    public var start: Int64  // ns
    public var end: Int64  // ns
    public var payload: String

    public init(start: Int64, end: Int64, payload: String) {
      self.start = start
      self.end = end
      self.payload = payload
    }
  }

  /// File extension for a Matroska subtitle codec, or `nil` when it is not a text format.
  public static func fileExtension(forCodec codec: String) -> String? {
    switch codec {
    case "S_TEXT/ASS", "S_ASS": return "ass"
    case "S_TEXT/SSA", "S_SSA": return "ssa"
    case "S_TEXT/UTF8", "S_TEXT/ASCII": return "srt"
    case "S_TEXT/WEBVTT": return "vtt"
    default: return nil
    }
  }

  /// `H:MM:SS.cc`.
  public static func assTime(_ ns: Int64) -> String {
    let cs = max(0, (ns + 5_000_000) / 10_000_000)
    return String(
      format: "%d:%02d:%02d.%02d", Int(cs / 360_000), Int(cs / 6000 % 60), Int(cs / 100 % 60),
      Int(cs % 100))
  }

  /// `HH:MM:SS,mmm` (or `.mmm` for WebVTT).
  public static func srtTime(_ ns: Int64, separator: String = ",") -> String {
    let ms = max(0, (ns + 500_000) / 1_000_000)
    return String(
      format: "%02d:%02d:%02d%@%03d", Int(ms / 3_600_000), Int(ms / 60000 % 60),
      Int(ms / 1000 % 60), separator, Int(ms % 1000))
  }

  /// One Matroska ASS block (`ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text`)
  /// → `Dialogue: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text`.
  public static func dialogueLine(_ event: Event) -> (readOrder: Int, line: String) {
    let parts = event.payload.split(separator: ",", maxSplits: 8, omittingEmptySubsequences: false)
      .map(String.init)
    var fields = parts
    while fields.count < 9 { fields.append("") }
    let readOrder = Int(fields[0].trimmingCharacters(in: .whitespaces)) ?? 0
    let text = fields[8].replacingOccurrences(of: "\r\n", with: "\\N").replacingOccurrences(
      of: "\n", with: "\\N")
    let line =
      "Dialogue: \(fields[1]),\(assTime(event.start)),\(assTime(event.end)),\(fields[2]),\(fields[3]),\(fields[4]),\(fields[5]),\(fields[6]),\(fields[7]),\(text)"
    return (readOrder, line)
  }

  public static func ass(header: String, events: [Event]) -> String {
    var head = header.replacingOccurrences(of: "\r\n", with: "\n")
    while head.hasSuffix("\n\n") { head.removeLast() }
    if !head.hasSuffix("\n") { head += "\n" }
    if !head.contains("[Events]") {
      head +=
        "\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    }
    struct Line {
      let index: Int
      let start: Int64
      let readOrder: Int
      let text: String
    }
    var rows: [Line] = []
    for (i, e) in events.enumerated() {
      let d = dialogueLine(e)
      rows.append(Line(index: i, start: e.start, readOrder: d.readOrder, text: d.line))
    }
    // `ReadOrder` restores the original script order (matters for ASS collision/layering).
    rows.sort { a, b in
      if a.readOrder != b.readOrder { return a.readOrder < b.readOrder }
      if a.start != b.start { return a.start < b.start }
      return a.index < b.index
    }
    let lines = rows.map(\.text)
    return head + lines.joined(separator: "\n") + (lines.isEmpty ? "" : "\n")
  }

  public static func srt(events: [Event]) -> String {
    var out = ""
    for (i, e) in events.sorted(by: { $0.start < $1.start }).enumerated() {
      out += "\(i + 1)\n\(srtTime(e.start)) --> \(srtTime(e.end))\n"
      out += e.payload.replacingOccurrences(of: "\r\n", with: "\n") + "\n\n"
    }
    return out
  }

  public static func vtt(events: [Event]) -> String {
    var out = "WEBVTT\n\n"
    for e in events.sorted(by: { $0.start < $1.start }) {
      out += "\(srtTime(e.start, separator: ".")) --> \(srtTime(e.end, separator: "."))\n"
      out += e.payload.replacingOccurrences(of: "\r\n", with: "\n") + "\n\n"
    }
    return out
  }
}

// MARK: - Remuxer

/// Cached, deduplicated `.mkv` → `.mp4` remuxing plus embedded subtitle extraction.
public final class MatroskaRemuxer: @unchecked Sendable {
  public static let shared = MatroskaRemuxer()

  /// `Caches/KotoriRemux/`.
  public let cacheDirectory: URL
  /// Remuxed files kept in the cache (least recently used are pruned).
  public var maxCachedFiles = 3
  /// How Opus audio is written.
  public enum AudioPolicy: Equatable, Sendable {
    /// Copy Opus (`Opus` + `dOps`) when the system plays it from MP4 (probed once with
    /// `AVURLAsset`), otherwise transcode to AAC.
    case automatic
    /// Always copy Opus packets untouched.
    case copyOpus
    /// Always transcode Opus to AAC-LC.
    case transcodeToAAC
  }

  public var audioPolicy: AudioPolicy = .automatic

  /// `true` forces the Opus → AAC transcode, `false` forces the Opus copy.
  public var preferAACAudio: Bool {
    get { audioPolicy == .transcodeToAAC }
    set { audioPolicy = newValue ? .transcodeToAAC : .copyOpus }
  }

  private final class ProbeState: @unchecked Sendable {
    let lock = NSLock()
    var opusInMP4Playable: Bool?
  }
  private static let probeState = ProbeState()

  /// Whether this system played a stream-copied `Opus` MP4 track (`nil` until probed).
  public static var opusInMP4Playable: Bool? {
    get { probeState.lock.withLock { probeState.opusInMP4Playable } }
    set { probeState.lock.withLock { probeState.opusInMP4Playable = newValue } }
  }

  private let lock = NSLock()
  private var jobs: [String: Job] = [:]

  private final class Job: @unchecked Sendable {
    let group = DispatchGroup()
    var result: Result<Any, Error> = .failure(MatroskaError.io("pending"))
  }

  public init(cacheDirectory: URL? = nil) {
    let base =
      cacheDirectory
      ?? (FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
      ?? FileManager.default.temporaryDirectory).appendingPathComponent(
        "KotoriRemux", isDirectory: true)
    self.cacheDirectory = base
  }

  /// Video codecs copied as-is.
  public static let supportedVideoCodecs: Set<String> = ["V_MPEGH/ISO/HEVC", "V_MPEG4/ISO/AVC"]

  /// Stable cache key: FNV-1a 64 of `path|size|mtime`.
  public static func cacheKey(path: String, size: Int64, mtime: Double) -> String {
    var hash: UInt64 = 0xCBF2_9CE4_8422_2325
    for b in "\(path)|\(size)|\(Int64(mtime * 1000))".utf8 {
      hash ^= UInt64(b)
      hash = hash &* 0x0000_0100_0000_01B3
    }
    return String(format: "%016llx", hash)
  }

  private func key(for url: URL) throws -> String {
    let url = url.resolvingSymlinksInPath()
    let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
    let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
    let mtime = (attrs[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
    return MatroskaRemuxer.cacheKey(path: url.standardizedFileURL.path, size: size, mtime: mtime)
  }

  /// Cached `.mp4` for `url`, if already remuxed.
  public func cachedOutputURL(for url: URL) -> URL? {
    guard let key = try? key(for: url) else { return nil }
    let out = cacheDirectory.appendingPathComponent("\(key).mp4")
    let size =
      (try? FileManager.default.attributesOfItem(atPath: out.path)[.size] as? NSNumber)?
      .int64Value ?? 0
    return size > 0 ? out : nil
  }

  /// Returns a playable `.mp4` for the Matroska file at `url` (blocking). Cached outputs return
  /// in O(1); concurrent calls for the same file share one remux. Embedded text subtitles are
  /// extracted next to the video in the same pass.
  public func remuxIfNeeded(at url: URL) throws -> URL {
    let key = try key(for: url)
    let out = cacheDirectory.appendingPathComponent("\(key).mp4")
    if let cached = cachedOutputURL(for: url) {
      touch(cached)
      return cached
    }
    return try runJob("mp4:\(key)") { () throws -> URL in
      try FileManager.default.createDirectory(
        at: self.cacheDirectory, withIntermediateDirectories: true)
      if let cached = self.cachedOutputURL(for: url) { return cached }
      let file = try MatroskaDemuxer.parse(url) { t in
        t.kind == .video || t.kind == .audio
          || MatroskaSubtitleWriter.fileExtension(forCodec: t.codecID) != nil
      }
      self.extractSubtitlesIfNeeded(at: url, key: key, parsed: file)
      let tmp = self.cacheDirectory.appendingPathComponent("\(key).\(UUID().uuidString).tmp")
      defer { try? FileManager.default.removeItem(at: tmp) }
      try withAutoreleasePool { try self.writePlayableMP4(file, source: url, to: tmp) }
      try? FileManager.default.removeItem(at: out)
      try FileManager.default.moveItem(at: tmp, to: out)
      self.prune(keeping: out)
      return out
    }
  }

  /// Extracts embedded text subtitles next to `url` once per (path, size, mtime) (a marker is
  /// kept in the cache directory). Returns the sidecar files written by this call.
  @discardableResult
  public func extractSubtitlesIfNeeded(at url: URL) -> [URL] {
    guard let key = try? key(for: url) else { return [] }
    return extractSubtitlesIfNeeded(at: url, key: key, parsed: nil)
  }

  /// Sidecars written for `url` by an earlier extraction (from the marker), or `nil`.
  public func extractedSubtitleNames(for url: URL) -> [String]? {
    guard let key = try? key(for: url),
      let data = FileManager.default.contents(
        atPath: cacheDirectory.appendingPathComponent("\(key).subs").path)
    else { return nil }
    return String(decoding: data, as: UTF8.self).split(separator: "\n").map(String.init)
  }

  /// Subtitle file extensions that count as sidecars.
  static let sidecarExtensions: Set<String> = ["srt", "ass", "ssa", "vtt"]

  /// `true` when `names` (a directory listing) has a sidecar subtitle for video `stem`
  /// (`<stem>.srt`, `<stem>.ja.srt`, `<stem>.embedded2.en.ass`, …).
  public static func hasSidecarSubtitle(stem: String, in names: [String]) -> Bool {
    let prefix = stem.lowercased() + "."
    return names.contains { name in
      let lower = name.lowercased()
      return lower.hasPrefix(prefix)
        && sidecarExtensions.contains((lower as NSString).pathExtension)
    }
  }

  /// The `.mkv` entries of a directory listing that have no sidecar subtitle yet (only those
  /// are worth scanning for embedded text tracks).
  public static func videosNeedingSubtitleExtraction(_ names: [String]) -> [String] {
    names.filter { name in
      (name as NSString).pathExtension.lowercased() == "mkv"
        && !hasSidecarSubtitle(stem: (name as NSString).deletingPathExtension, in: names)
    }
  }

  @discardableResult
  private func extractSubtitlesIfNeeded(at url: URL, key: String, parsed: MatroskaFile?) -> [URL] {
    let marker = cacheDirectory.appendingPathComponent("\(key).subs")
    if FileManager.default.fileExists(atPath: marker.path) { return [] }
    if parsed == nil {
      // A sidecar (e.g. `<stem>.ja.srt`) already exists: skip in O(1) instead of scanning the
      // whole Matroska file for subtitle blocks.
      let dir = url.deletingLastPathComponent().path
      let names = (try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? []
      if MatroskaRemuxer.hasSidecarSubtitle(
        stem: url.deletingPathExtension().lastPathComponent, in: names)
      {
        return []
      }
    }
    let written = try? runJob("subs:\(key)") { () -> [URL] in
      if FileManager.default.fileExists(atPath: marker.path) { return [] }
      try? FileManager.default.createDirectory(
        at: self.cacheDirectory, withIntermediateDirectories: true)
      let file =
        parsed
        ?? (try? MatroskaDemuxer.parse(url) { t in
          MatroskaSubtitleWriter.fileExtension(forCodec: t.codecID) != nil
        })
      var written: [URL] = []
      if let file { written = (try? self.extractSubtitles(from: file, source: url)) ?? [] }
      // Also written for non-Matroska / unparsable files so they are not re-scanned.
      try? Data(written.map(\.lastPathComponent).joined(separator: "\n").utf8).write(
        to: marker, options: .atomic)
      return written
    }
    return written ?? []
  }

  private func runJob<T>(_ key: String, _ work: () throws -> T) throws -> T {
    lock.lock()
    if let job = jobs[key] {
      lock.unlock()
      job.group.wait()
      guard let value = try job.result.get() as? T else { throw MatroskaError.io("job type") }
      return value
    }
    let job = Job()
    job.group.enter()
    jobs[key] = job
    lock.unlock()
    let result = Result { try work() }
    job.result = result.map { $0 as Any }
    lock.lock()
    jobs[key] = nil
    lock.unlock()
    job.group.leave()
    return try result.get()
  }

  private func touch(_ url: URL) {
    try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: url.path)
  }

  private func prune(keeping current: URL) {
    let fm = FileManager.default
    guard
      let items = try? fm.contentsOfDirectory(
        at: cacheDirectory, includingPropertiesForKeys: [.contentModificationDateKey])
    else { return }
    let mp4s = items.filter { $0.pathExtension == "mp4" && $0 != current }
      .map { url -> (URL, Date) in
        (
          url,
          (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?
            .contentModificationDate ?? .distantPast
        )
      }
      .sorted { $0.1 > $1.1 }
    for (url, _) in mp4s.dropFirst(max(0, maxCachedFiles - 1)) { try? fm.removeItem(at: url) }
  }

  // MARK: Subtitle sidecars

  /// Writes `<stem>.<lang>.<ext>` (or `<stem>.embedded<n>.<lang>.<ext>` when taken) for every
  /// text subtitle track whose language has no sidecar yet.
  func extractSubtitles(from file: MatroskaFile, source: URL) throws -> [URL] {
    let textTracks = file.tracks.filter {
      MatroskaSubtitleWriter.fileExtension(forCodec: $0.codecID) != nil
        && !$0.hasUnsupportedEncoding && file.frames[$0.number] != nil
    }
    guard !textTracks.isEmpty else { return [] }
    let fm = FileManager.default
    let dir = source.deletingLastPathComponent()
    let stem = source.deletingPathExtension().lastPathComponent
    let existing = (try? fm.contentsOfDirectory(atPath: dir.path)) ?? []
    let existingLanguages = Set(
      existing.compactMap { MatroskaRemuxer.sidecarLanguage(name: $0, stem: stem) })
    let reader = try MKVFileReader(url: source)
    var written: [URL] = []
    for (index, track) in textTracks.enumerated() {
      let lang = track.sidecarLanguage
      if existingLanguages.contains(lang.lowercased()) { continue }
      guard let ext = MatroskaSubtitleWriter.fileExtension(forCodec: track.codecID),
        let frames = file.frames[track.number], !frames.isEmpty
      else { continue }
      var events: [MatroskaSubtitleWriter.Event] = []
      let prefix = track.strippedHeader ?? Data()
      for (i, f) in frames.enumerated() {
        let data = prefix + (try reader.read(at: f.offset, count: f.size))
        let text = String(decoding: data, as: UTF8.self).trimmingCharacters(
          in: CharacterSet(charactersIn: "\0"))
        let nextStart = i + 1 < frames.count ? frames[i + 1].pts : f.pts + 5_000_000_000
        let end = f.duration.map { f.pts + $0 } ?? max(f.pts + 1_000_000, nextStart)
        events.append(.init(start: f.pts, end: end, payload: text))
      }
      let body: String
      switch ext {
      case "ass", "ssa":
        body = MatroskaSubtitleWriter.ass(
          header: String(decoding: track.codecPrivate, as: UTF8.self), events: events)
      case "vtt": body = MatroskaSubtitleWriter.vtt(events: events)
      default: body = MatroskaSubtitleWriter.srt(events: events)
      }
      var target = dir.appendingPathComponent("\(stem).\(lang).\(ext)")
      if fm.fileExists(atPath: target.path) {
        target = dir.appendingPathComponent("\(stem).embedded\(index + 1).\(lang).\(ext)")
        if fm.fileExists(atPath: target.path) { continue }
      }
      do {
        try Data(body.utf8).write(to: target, options: .atomic)
        written.append(target)
      } catch {
        continue  // read-only media folder: skip silently
      }
    }
    return written
  }

  /// Language tag of an existing sidecar `<stem>.<…>.<lang>.<ext>`, lower-cased.
  static func sidecarLanguage(name: String, stem: String) -> String? {
    let lower = name.lowercased()
    guard lower.hasPrefix(stem.lowercased() + ".") else { return nil }
    let ext = (lower as NSString).pathExtension
    guard ["ass", "ssa", "srt", "vtt"].contains(ext) else { return nil }
    let middle = String(lower.dropFirst(stem.count + 1).dropLast(ext.count + 1))
    let skip: Set<String> = ["forced", "sdh", "cc", "default", "full", "signs", "songs"]
    for seg in middle.split(separator: ".").reversed().map(String.init) where !skip.contains(seg) {
      if seg.hasPrefix("embedded") { continue }
      return MatroskaTrack.iso639_2to1[seg] ?? seg
    }
    return nil
  }

  // MARK: MP4 assembly

  /// Remuxes a parsed file into `output` (no caching).
  public func remux(_ source: URL, to output: URL) throws {
    let file = try MatroskaDemuxer.parse(source) { t in t.kind == .video || t.kind == .audio }
    try writePlayableMP4(file, source: source, to: output)
  }

  /// `writeMP4` applying `audioPolicy`: under `.automatic` the first Opus copy is probed with
  /// `AVURLAsset` and rewritten with AAC if this system cannot play `Opus` from MP4.
  func writePlayableMP4(_ file: MatroskaFile, source: URL, to output: URL) throws {
    let audio = MatroskaRemuxer.pick(file.tracks) {
      $0.kind == .audio && !(file.frames[$0.number]?.isEmpty ?? true)
    }
    guard audio?.codecID == "A_OPUS" else {
      try writeMP4(file, source: source, to: output, copyOpus: false)
      return
    }
    switch audioPolicy {
    case .copyOpus:
      try writeMP4(file, source: source, to: output, copyOpus: true)
    case .transcodeToAAC:
      try writeMP4(file, source: source, to: output, copyOpus: false)
    case .automatic:
      if MatroskaRemuxer.opusInMP4Playable == false {
        try writeMP4(file, source: source, to: output, copyOpus: false)
        return
      }
      try writeMP4(file, source: source, to: output, copyOpus: true)
      guard MatroskaRemuxer.opusInMP4Playable == nil,
        let playable = MatroskaRemuxer.probeAudioPlayable(output)
      else { return }
      MatroskaRemuxer.opusInMP4Playable = playable
      if !playable {
        try? FileManager.default.removeItem(at: output)
        try writeMP4(file, source: source, to: output, copyOpus: false)
      }
    }
  }

  /// Whether AVFoundation (the engine behind WebKit's `<video>`) can play the first audio
  /// track of `url`; `nil` when unknown (no AVFoundation, no audio track, or timeout).
  static func probeAudioPlayable(_ url: URL, timeout: TimeInterval = 10) -> Bool? {
    #if canImport(AVFoundation)
      final class Box: @unchecked Sendable { var value: Bool? }
      let box = Box()
      let done = DispatchSemaphore(value: 0)
      // AVFoundation picks the container from the path extension and remux jobs write `*.tmp`:
      // probe through a `.m4v` hard link (never pruned as a cached `.mp4`).
      var probeURL = url
      var link: URL?
      if url.pathExtension.lowercased() != "mp4" {
        let candidate = url.deletingLastPathComponent().appendingPathComponent(
          "probe-\(UUID().uuidString).m4v")
        if (try? FileManager.default.linkItem(at: url, to: candidate)) != nil {
          probeURL = candidate
          link = candidate
        }
      }
      defer { link.map { try? FileManager.default.removeItem(at: $0) } }
      let target = probeURL
      Task.detached(priority: .userInitiated) {
        defer { done.signal() }
        let asset = AVURLAsset(url: target)
        guard let track = try? await asset.loadTracks(withMediaType: .audio).first else { return }
        box.value = try? await track.load(.isPlayable)
      }
      guard done.wait(timeout: .now() + timeout) == .success else { return nil }
      return box.value
    #else
      return nil
    #endif
  }

  private static func pick(_ tracks: [MatroskaTrack], _ ok: (MatroskaTrack) -> Bool)
    -> MatroskaTrack?
  {
    let candidates = tracks.filter { ok($0) && $0.isEnabled && !$0.hasUnsupportedEncoding }
    return candidates.first { $0.isDefault } ?? candidates.first
  }

  func writeMP4(_ file: MatroskaFile, source: URL, to output: URL, copyOpus: Bool) throws {
    guard
      let video = MatroskaRemuxer.pick(
        file.tracks,
        {
          $0.kind == .video && MatroskaRemuxer.supportedVideoCodecs.contains($0.codecID)
            && !(file.frames[$0.number]?.isEmpty ?? true)
        })
    else {
      let codecs = file.tracks.filter { $0.kind == .video }.map(\.codecID).joined(separator: ",")
      throw MatroskaError.unsupported("video codec \(codecs.isEmpty ? "none" : codecs)")
    }
    let reader = try MKVFileReader(url: source)
    var sources = [reader]
    let videoFrames = file.frames[video.number] ?? []
    let vts: UInt32 = 90_000
    func ticks(_ ns: Int64, _ ts: UInt32) -> Int64 {
      let num = ns * Int64(ts)
      return num >= 0
        ? (num + 500_000_000) / 1_000_000_000 : -((-num + 500_000_000) / 1_000_000_000)
    }
    let ptsTicks = videoFrames.map { ticks($0.pts, vts) }
    let frameDuration =
      video.defaultDuration.map { ticks(Int64($0), vts) }
      ?? videoFrames.last?.duration.map { ticks($0, vts) } ?? 3754
    let timing = MP4VideoTiming(pts: ptsTicks, lastDuration: max(1, frameDuration))
    let isHEVC = video.codecID == "V_MPEGH/ISO/HEVC"
    let config: Data =
      isHEVC
      ? MP4Bytes.box("hvcC", MP4Codec.hvcCWithCompleteArrays(video.codecPrivate))
      : MP4Bytes.box("avcC", video.codecPrivate)
    var pasp = Data()
    if video.displayWidth > 0, video.displayHeight > 0, video.pixelWidth > 0,
      video.pixelHeight > 0,
      video.displayWidth * video.pixelHeight != video.displayHeight * video.pixelWidth
    {
      var p = MP4Bytes()
      p.u32(UInt32(video.displayWidth * video.pixelHeight))
      p.u32(UInt32(video.displayHeight * video.pixelWidth))
      pasp = MP4Bytes.box("pasp", p.data)
    }
    var vspec = MP4TrackSpec(
      handler: .video, timescale: vts,
      sampleEntry: MP4Codec.visualSampleEntry(
        isHEVC ? "hvc1" : "avc1", width: video.pixelWidth, height: video.pixelHeight,
        config: config + pasp),
      language: video.language)
    vspec.width =
      video.displayWidth > 0 && video.displayHeight > 0
      ? video.pixelHeight * video.displayWidth / max(1, video.displayHeight) : video.pixelWidth
    vspec.height = video.pixelHeight
    vspec.samples = videoFrames.map { MP4SampleRef(file: 0, offset: $0.offset, size: $0.size) }
    vspec.samplePrefix = video.strippedHeader ?? Data()
    vspec.deltas = timing.sampleDeltas
    vspec.compositionOffsets = timing.compositionOffsets
    let sync = videoFrames.enumerated().filter { $0.element.keyframe }.map { UInt32($0.offset + 1) }
    vspec.syncSamples = sync.count == videoFrames.count ? nil : (sync.isEmpty ? [1] : sync)
    vspec.mediaTime = timing.shift
    let videoStartNs = videoFrames.map(\.pts).min() ?? 0

    var specs = [vspec]
    var audioStartNs: Int64?
    var aspecIndex: Int?
    if let audio = MatroskaRemuxer.pick(
      file.tracks,
      {
        $0.kind == .audio && !(file.frames[$0.number]?.isEmpty ?? true)
      }),
      // Its own reader (window) for the audio track: sharing one 1 MB window with the video
      // track made every interleaved 0.5 s chunk re-read the window (GBs per episode).
      let audioReader = try? MKVFileReader(url: source),
      let built = try? buildAudio(
        audio, frames: file.frames[audio.number] ?? [], reader: audioReader, copyOpus: copyOpus)
    {
      if let extra = built.extraSource { sources.append(extra) }
      var spec = built.spec
      if built.extraSource != nil {
        spec.samples = spec.samples.map {
          var s = $0; s.file = sources.count - 1; return s
        }
      }
      audioStartNs = file.frames[audio.number]?.first?.pts
      specs.append(spec)
      aspecIndex = 1
    }

    // Edit lists aligned to a common zero.
    let globalStart = min(videoStartNs, audioStartNs ?? videoStartNs)
    let mts = Int64(MP4Muxer.movieTimescale)
    specs[0].emptyEdit = (videoStartNs - globalStart) * mts / 1_000_000_000
    specs[0].segmentDuration = timing.presentationDuration * mts / Int64(vts)
    if let ai = aspecIndex, let start = audioStartNs {
      let a = specs[ai]
      let mediaDuration = a.deltas.reduce(Int64(0)) { $0 + Int64($1) }
      specs[ai].emptyEdit = (start - globalStart) * mts / 1_000_000_000
      specs[ai].segmentDuration =
        max(0, mediaDuration - a.mediaTime) * mts / Int64(max(1, a.timescale))
    }
    try MP4Muxer(tracks: specs, sources: sources).write(to: output)
  }

  struct BuiltAudio {
    var spec: MP4TrackSpec
    var extraSource: MKVFileReader?
  }

  private func buildAudio(
    _ audio: MatroskaTrack, frames: [MatroskaFrame], reader: MKVFileReader, copyOpus: Bool
  ) throws -> BuiltAudio {
    let rate = Int(audio.sampleRate.rounded())
    let channels = max(1, audio.channels)
    switch audio.codecID {
    case _ where audio.codecID.hasPrefix("A_AAC"):
      var asc = audio.codecPrivate
      if asc.isEmpty { asc = MP4Codec.aacAudioSpecificConfig(sampleRate: rate, channels: channels) }
      let ts = UInt32(max(1, Int(audio.samplingFrequency.rounded())))
      var spec = MP4TrackSpec(
        handler: .audio, timescale: ts,
        sampleEntry: MP4Codec.audioSampleEntry(
          "mp4a", channels: channels, sampleRate: Int(ts),
          config: MP4Codec.esds(objectType: 0x40, decoderSpecificInfo: asc, bitrate: 0)),
        language: audio.language)
      spec.samples = frames.map { MP4SampleRef(file: 0, offset: $0.offset, size: $0.size) }
      spec.samplePrefix = audio.strippedHeader ?? Data()
      spec.deltas = Array(repeating: 1024, count: frames.count)
      return BuiltAudio(spec: spec, extraSource: reader)
    case "A_MPEG/L3":
      let ts = UInt32(max(1, rate))
      var spec = MP4TrackSpec(
        handler: .audio, timescale: ts,
        sampleEntry: MP4Codec.audioSampleEntry(
          "mp4a", channels: channels, sampleRate: rate,
          config: MP4Codec.esds(objectType: 0x6B, decoderSpecificInfo: nil, bitrate: 0)),
        language: audio.language)
      spec.samples = frames.map { MP4SampleRef(file: 0, offset: $0.offset, size: $0.size) }
      spec.samplePrefix = audio.strippedHeader ?? Data()
      spec.deltas = Array(repeating: rate > 24000 ? 1152 : 576, count: frames.count)
      return BuiltAudio(spec: spec, extraSource: reader)
    default:
      break
    }
    let isOpus = audio.codecID == "A_OPUS"
    if !(isOpus && copyOpus),
      let transcoded = try? transcodeToAAC(audio, frames: frames, reader: reader)
    {
      return transcoded
    }
    if audio.codecID == "A_OPUS", let dops = OpusPacket.dOps(fromOpusHead: audio.codecPrivate) {
      var spec = MP4TrackSpec(
        handler: .audio, timescale: 48_000,
        sampleEntry: MP4Codec.audioSampleEntry(
          "Opus", channels: channels, sampleRate: 48_000, config: MP4Bytes.box("dOps", dops)),
        language: audio.language)
      spec.samples = frames.map { MP4SampleRef(file: 0, offset: $0.offset, size: $0.size) }
      spec.samplePrefix = audio.strippedHeader ?? Data()
      let prefix = [UInt8](audio.strippedHeader ?? Data())
      var deltas = [UInt32]()
      deltas.reserveCapacity(frames.count)
      for f in frames {
        let head = prefix + [UInt8](try reader.read(at: f.offset, count: min(f.size, 2)))
        deltas.append(UInt32(max(1, OpusPacket.sampleCount(head))))
      }
      spec.deltas = deltas
      spec.mediaTime = Int64(OpusPacket.preSkip(fromOpusHead: audio.codecPrivate))
      return BuiltAudio(spec: spec, extraSource: reader)
    }
    throw MatroskaError.unsupported("audio codec \(audio.codecID)")
  }

  /// Decodes the track with the system codecs and re-encodes AAC-LC into a temp file.
  private func transcodeToAAC(
    _ audio: MatroskaTrack, frames: [MatroskaFrame], reader: MKVFileReader
  )
    throws -> BuiltAudio
  {
    #if canImport(AVFAudio)
      let encoded = try MatroskaAudioTranscoder.transcode(
        track: audio, frames: frames, reader: reader, directory: cacheDirectory)
      defer { try? FileManager.default.removeItem(at: encoded.url) }
      let source = try MKVFileReader(url: encoded.url)
      // The temp file stays readable through the open handle after unlinking.
      var spec = MP4TrackSpec(
        handler: .audio, timescale: UInt32(encoded.sampleRate),
        sampleEntry: MP4Codec.audioSampleEntry(
          "mp4a", channels: encoded.channels, sampleRate: encoded.sampleRate,
          config: MP4Codec.esds(
            objectType: 0x40,
            decoderSpecificInfo: MP4Codec.aacAudioSpecificConfig(
              sampleRate: encoded.sampleRate, channels: encoded.channels),
            bitrate: encoded.bitrate)),
        language: audio.language)
      spec.samples = encoded.packets.map { MP4SampleRef(file: -1, offset: $0.0, size: $0.1) }
      spec.deltas = Array(repeating: 1024, count: encoded.packets.count)
      spec.mediaTime = Int64(encoded.primingFrames)
      spec.bitrate = encoded.bitrate
      return BuiltAudio(spec: spec, extraSource: source)
    #else
      throw MatroskaError.unsupported("no system audio codecs")
    #endif
  }
}

#if canImport(AVFAudio)
  /// System-codec audio → AAC-LC (`AVAudioConverter` over `AudioToolbox`'s Opus / FLAC / AC-3 /
  /// E-AC-3 decoders and the AAC encoder), streamed through a temp file to keep memory flat.
  enum MatroskaAudioTranscoder {
    struct Output {
      let url: URL
      let packets: [(Int64, Int)]
      let sampleRate: Int
      let channels: Int
      let bitrate: UInt32
      let primingFrames: Int
    }

    static func formatID(for codec: String) -> AudioFormatID? {
      switch codec {
      case "A_OPUS": return kAudioFormatOpus
      case "A_FLAC": return kAudioFormatFLAC
      case "A_AC3", "A_AC3/BSID9", "A_AC3/BSID10": return kAudioFormatAC3
      case "A_EAC3": return kAudioFormatEnhancedAC3
      case "A_MPEG/L2": return kAudioFormatMPEGLayer2
      case "A_ALAC": return kAudioFormatAppleLossless
      default: return nil
      }
    }

    /// Magic cookies to try, in order (`nil` = none). Apple's Opus decoder needs no cookie for
    /// mono/stereo (mapping family 0); FLAC wants the STREAMINFO metadata.
    static func cookieCandidates(for track: MatroskaTrack) -> [Data?] {
      let cp = track.codecPrivate
      switch track.codecID {
      case "A_OPUS": return track.channels <= 2 ? [nil, cp] : [cp, nil]
      case "A_FLAC":
        var out: [Data?] = [cp]
        if cp.count > 4, cp.prefix(4) == Data("fLaC".utf8) {
          let blocks = cp.dropFirst(4)
          out.append(Data(blocks))
          out.append(Data([0, 0, 0, 0]) + blocks)
        }
        return out
      case "A_AC3", "A_AC3/BSID9", "A_AC3/BSID10", "A_EAC3": return [nil]
      default: return cp.isEmpty ? [nil] : [cp, nil]
      }
    }

    static func transcode(
      track: MatroskaTrack, frames: [MatroskaFrame], reader: MKVFileReader, directory: URL
    ) throws -> Output {
      var lastError: Error = MatroskaError.unsupported("audio codec \(track.codecID)")
      // Opus packets may change duration mid-stream (2.5–120 ms): prefer a variable-frames
      // input format (`mFramesPerPacket = 0` + per-packet `mVariableFramesInPacket`), falling
      // back to the first packet's fixed size for decoders that insist on it.
      let variableModes = track.codecID == "A_OPUS" ? [true, false] : [false]
      for variable in variableModes {
        for cookie in cookieCandidates(for: track) {
          do {
            return try transcodeOnce(
              track: track, frames: frames, reader: reader, directory: directory, cookie: cookie,
              variableFrames: variable)
          } catch {
            lastError = error
          }
        }
      }
      throw lastError
    }

    static func transcodeOnce(
      track: MatroskaTrack, frames: [MatroskaFrame], reader: MKVFileReader, directory: URL,
      cookie: Data?, variableFrames: Bool = false
    ) throws -> Output {
      guard let fmtID = formatID(for: track.codecID) else {
        throw MatroskaError.unsupported("audio codec \(track.codecID)")
      }
      let prefix = track.strippedHeader ?? Data()
      let isOpus = track.codecID == "A_OPUS"
      let inRate = isOpus ? 48_000.0 : track.sampleRate
      let channels = max(1, track.channels)
      var framesPerPacket: UInt32 = 0
      if isOpus, !variableFrames, let first = frames.first {
        let head = prefix + (try reader.read(at: first.offset, count: min(first.size, 2)))
        framesPerPacket = UInt32(OpusPacket.sampleCount([UInt8](head)))
      } else if fmtID == kAudioFormatAC3 || fmtID == kAudioFormatEnhancedAC3 {
        framesPerPacket = 1536
      } else if fmtID == kAudioFormatFLAC, track.codecPrivate.count >= 12 {
        // fLaC + METADATA_BLOCK_HEADER(4) + STREAMINFO min/max block size.
        let b = [UInt8](track.codecPrivate)
        let minBlock = UInt32(b[8]) << 8 | UInt32(b[9])
        let maxBlock = UInt32(b[10]) << 8 | UInt32(b[11])
        if minBlock == maxBlock { framesPerPacket = maxBlock }
      }
      var asbd = AudioStreamBasicDescription(
        mSampleRate: inRate, mFormatID: fmtID, mFormatFlags: 0, mBytesPerPacket: 0,
        mFramesPerPacket: framesPerPacket, mBytesPerFrame: 0, mChannelsPerFrame: UInt32(channels),
        mBitsPerChannel: 0, mReserved: 0)
      let inLayout: AVAudioChannelLayout?
      switch channels {
      case 1: inLayout = AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_Mono)
      case 2: inLayout = AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_Stereo)
      default:
        inLayout = AVAudioChannelLayout(
          layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | UInt32(channels))
      }
      guard let inLayout,
        let inFormat = AVAudioFormat(streamDescription: &asbd, channelLayout: inLayout)
      else { throw MatroskaError.unsupported("input format") }
      if let cookie, !cookie.isEmpty { inFormat.magicCookie = cookie }
      let outChannels = min(channels, 2)
      let outRate = [48_000, 44_100, 32_000, 24_000, 22_050, 16_000].min {
        abs(Double($0) - inRate) < abs(Double($1) - inRate)
      }!
      let pcmFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32, sampleRate: inRate, interleaved: false,
        channelLayout: inLayout)
      guard let decoder = AVAudioConverter(from: inFormat, to: pcmFormat) else {
        throw MatroskaError.unsupported("no decoder for \(track.codecID)")
      }
      var aacASBD = AudioStreamBasicDescription(
        mSampleRate: Double(outRate), mFormatID: kAudioFormatMPEG4AAC, mFormatFlags: 0,
        mBytesPerPacket: 0, mFramesPerPacket: 1024, mBytesPerFrame: 0,
        mChannelsPerFrame: UInt32(outChannels), mBitsPerChannel: 0, mReserved: 0)
      guard
        let outLayout = AVAudioChannelLayout(
          layoutTag: outChannels == 1 ? kAudioChannelLayoutTag_Mono : kAudioChannelLayoutTag_Stereo),
        let aacFormat = AVAudioFormat(streamDescription: &aacASBD, channelLayout: outLayout),
        let encoder = AVAudioConverter(from: pcmFormat, to: aacFormat)
      else { throw MatroskaError.unsupported("no AAC encoder") }
      if channels > 2 { encoder.downmix = true }
      let bitrate: UInt32 = outChannels == 1 ? 96_000 : 192_000
      encoder.bitRate = Int(bitrate)

      let url = directory.appendingPathComponent("aac-\(UUID().uuidString).raw")
      guard FileManager.default.createFile(atPath: url.path, contents: nil),
        let out = FileHandle(forWritingAtPath: url.path)
      else { throw MatroskaError.io("cannot create AAC temp file") }
      defer { try? out.close() }
      var packets: [(Int64, Int)] = []
      // ~1.07 AAC packets (1024 frames) per 20 ms Opus packet (960 frames).
      packets.reserveCapacity(frames.count + frames.count / 8 + 16)
      var written: Int64 = 0
      var pending = Data()
      pending.reserveCapacity(1 << 20)
      let pipeline = try DecodePipeline(
        frames: frames, reader: reader, prefix: prefix, inFormat: inFormat, pcmFormat: pcmFormat,
        decoder: decoder, variableFrames: isOpus && variableFrames)
      // One reusable output buffer: the converter rewrites it on every call and the packets are
      // copied out right away, so memory stays flat for any episode length.
      let outBuffer = AVAudioCompressedBuffer(
        format: aacFormat, packetCapacity: 64,
        maximumPacketSize: max(encoder.maximumOutputPacketSize, 1536))

      var finished = false
      while !finished {
        // Drain AVFAudio's autoreleased temporaries every iteration (peak memory < 2 MB).
        try autoreleasepool {
          outBuffer.packetCount = 0
          outBuffer.byteLength = 0
          var error: NSError?
          let status = encoder.convert(to: outBuffer, error: &error) { [pipeline] _, outStatus in
            if let pcm = pipeline.decodeChunk() {
              outStatus.pointee = .haveData
              return pcm
            }
            outStatus.pointee = .endOfStream
            return nil
          }
          if let decodeError = pipeline.decodeError { throw decodeError }
          if status == .error { throw error ?? MatroskaError.unsupported("AAC encode failed") }
          let count = Int(outBuffer.packetCount)
          if count > 0, let descs = outBuffer.packetDescriptions {
            for i in 0..<count {
              let d = descs[i]
              let size = Int(d.mDataByteSize)
              pending.append(
                outBuffer.data.advanced(by: Int(d.mStartOffset)).assumingMemoryBound(
                  to: UInt8.self),
                count: size)
              packets.append((written, size))
              written += Int64(size)
            }
            if pending.count > 1 << 20 {
              try out.write(contentsOf: pending)
              pending.removeAll(keepingCapacity: true)
            }
          }
          if status == .endOfStream || (status == .inputRanDry && pipeline.decodeDone)
            || (count == 0 && pipeline.decodeDone)
          {
            finished = true
          }
        }
      }
      if !pending.isEmpty { try out.write(contentsOf: pending) }
      guard !packets.isEmpty else {
        throw MatroskaError.unsupported("AAC encoder produced nothing")
      }
      let leading = Int(encoder.primeInfo.leadingFrames)
      return Output(
        url: url, packets: packets, sampleRate: outRate, channels: outChannels, bitrate: bitrate,
        primingFrames: leading > 0 ? leading : 2112)
    }

    /// Pull-model decoder feeding the AAC encoder one PCM chunk at a time. It owns exactly one
    /// compressed input buffer (batches of up to `batchPackets` packets) and one PCM buffer,
    /// both reused for the whole track: an AudioConverter input buffer only has to stay valid
    /// until the converter asks for the next one.
    final class DecodePipeline: @unchecked Sendable {
      static let batchPackets = 32
      static let pcmFrames: AVAudioFrameCount = 8192

      let frames: [MatroskaFrame]
      let reader: MKVFileReader
      let prefix: Data
      let decoder: AVAudioConverter
      let variableFrames: Bool
      private let input: AVAudioCompressedBuffer
      private let pcm: AVAudioPCMBuffer
      private let maxPacket: Int
      var nextPacket = 0
      var decodeDone = false
      var decodeError: Error?

      init(
        frames: [MatroskaFrame], reader: MKVFileReader, prefix: Data, inFormat: AVAudioFormat,
        pcmFormat: AVAudioFormat, decoder: AVAudioConverter, variableFrames: Bool
      ) throws {
        self.frames = frames
        self.reader = reader
        self.prefix = prefix
        self.decoder = decoder
        self.variableFrames = variableFrames
        let maxPacket = max(frames.map(\.size).max() ?? 0, 1) + prefix.count
        self.maxPacket = maxPacket
        self.input = AVAudioCompressedBuffer(
          format: inFormat, packetCapacity: AVAudioPacketCount(DecodePipeline.batchPackets),
          maximumPacketSize: maxPacket)
        guard
          let pcm = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: DecodePipeline.pcmFrames)
        else { throw MatroskaError.unsupported("PCM buffer") }
        self.pcm = pcm
      }

      /// Refills the shared input buffer with the next batch of packets (`nil` at the end).
      private func nextInput() -> AVAudioCompressedBuffer? {
        guard nextPacket < frames.count, let descs = input.packetDescriptions else { return nil }
        let base = input.data.assumingMemoryBound(to: UInt8.self)
        var count = 0
        var bytes = 0
        let capacity = Int(input.packetCapacity)
        let maxBytes = capacity * maxPacket
        while nextPacket < frames.count, count < capacity {
          let f = frames[nextPacket]
          let size = f.size + prefix.count
          guard bytes + size <= maxBytes else { break }
          guard let body = try? reader.read(at: f.offset, count: f.size) else {
            nextPacket = frames.count
            break
          }
          var cursor = bytes
          prefix.withUnsafeBytes { raw in
            if let p = raw.baseAddress, raw.count > 0 {
              (base + cursor).update(from: p.assumingMemoryBound(to: UInt8.self), count: raw.count)
            }
          }
          cursor += prefix.count
          body.withUnsafeBytes { raw in
            if let p = raw.baseAddress, raw.count > 0 {
              (base + cursor).update(from: p.assumingMemoryBound(to: UInt8.self), count: raw.count)
            }
          }
          var variable: UInt32 = 0
          if variableFrames {
            let head = [UInt8](UnsafeBufferPointer(start: base + bytes, count: min(size, 2)))
            variable = UInt32(OpusPacket.sampleCount(head))
          }
          descs[count] = AudioStreamPacketDescription(
            mStartOffset: Int64(bytes), mVariableFramesInPacket: variable,
            mDataByteSize: UInt32(size))
          bytes += size
          count += 1
          nextPacket += 1
        }
        guard count > 0 else { return nil }
        input.packetCount = AVAudioPacketCount(count)
        input.byteLength = UInt32(bytes)
        return input
      }

      /// Next decoded PCM chunk (the shared buffer), or `nil` at end of stream / on error.
      func decodeChunk() -> AVAudioPCMBuffer? {
        while !decodeDone {
          pcm.frameLength = 0
          var error: NSError?
          let status = decoder.convert(to: pcm, error: &error) { [self] _, outStatus in
            if let buffer = self.nextInput() {
              outStatus.pointee = .haveData
              return buffer
            }
            outStatus.pointee = .endOfStream
            return nil
          }
          if status == .error {
            decodeError = error ?? MatroskaError.unsupported("decode failed")
            decodeDone = true
            return nil
          }
          if status == .endOfStream { decodeDone = true }
          if pcm.frameLength > 0 { return pcm }
        }
        return nil
      }
    }
  }
#endif
