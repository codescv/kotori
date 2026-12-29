import CryptoKit
import Foundation

// Native BitTorrent engine for Kotori (clean-room port of the Android `KotoriTorrentPlugin`).
//
// Supports:
// - Fetching `.torrent` files over HTTP(S) or resolving magnet links via BEP 10 / BEP 9 `ut_metadata`
// - HTTP/HTTPS & UDP (BEP 15) tracker announces (compact peers)
// - Multi-peer TCP BitTorrent wire protocol with pipelined 16 KiB block requests
// - SHA-1 piece verification & direct multi-file disk storage honoring selected files
//
// Plain `http://` URLs (trackers and `.torrent` downloads) are fetched over raw POSIX sockets so
// they are not blocked by App Transport Security; `https://` goes through URLSession.

// MARK: - Errors

/// Errors raised by the torrent engine. `description` is surfaced verbatim in `error` events.
public struct BitTorrentError: Error, LocalizedError, CustomStringConvertible, Equatable, Sendable {
  public let message: String

  public init(_ message: String) {
    self.message = message
  }

  public var description: String { message }
  public var errorDescription: String? { message }
}

// MARK: - Bencode

/// A decoded bencode value.
public enum BencodeValue: Equatable, Sendable {
  case integer(Int64)
  case bytes([UInt8])
  case list([BencodeValue])
  case dictionary([String: BencodeValue])

  /// Convenience for building byte-string values from text.
  public static func string(_ s: String) -> BencodeValue { .bytes(Array(s.utf8)) }

  /// UTF-8 view of a byte string (invalid sequences are replaced, like Java's `new String`).
  public var stringValue: String? {
    if case .bytes(let b) = self { return String(decoding: b, as: UTF8.self) }
    return nil
  }

  public var integerValue: Int64? {
    if case .integer(let v) = self { return v }
    return nil
  }

  public var bytesValue: [UInt8]? {
    if case .bytes(let b) = self { return b }
    return nil
  }

  public var listValue: [BencodeValue]? {
    if case .list(let l) = self { return l }
    return nil
  }

  public var dictionaryValue: [String: BencodeValue]? {
    if case .dictionary(let d) = self { return d }
    return nil
  }

  public subscript(key: String) -> BencodeValue? {
    dictionaryValue?[key]
  }
}

/// Minimal, zero-dependency bencode codec & raw `info` span locator.
public enum Bencode {
  private static let maxDepth = 256

  public static func decode(_ data: Data) throws -> BencodeValue {
    try decode([UInt8](data), from: 0).value
  }

  public static func decode(_ bytes: [UInt8]) throws -> BencodeValue {
    try decode(bytes, from: 0).value
  }

  /// Decodes one value starting at `index`, returning it with the index just past its end.
  public static func decode(_ buf: [UInt8], from index: Int) throws -> (
    value: BencodeValue, next: Int
  ) {
    try decode(buf, index, depth: 0)
  }

  private static func decode(_ buf: [UInt8], _ idx: Int, depth: Int) throws -> (
    value: BencodeValue, next: Int
  ) {
    guard idx >= 0, idx < buf.count else {
      throw BitTorrentError("Unexpected end of bencoded data")
    }
    guard depth < maxDepth else { throw BitTorrentError("Bencode nesting too deep") }
    let b = buf[idx]
    switch b {
    case UInt8(ascii: "i"):
      let end = try indexOf(buf, UInt8(ascii: "e"), from: idx + 1)
      let text = String(decoding: buf[(idx + 1)..<end], as: UTF8.self)
      guard let val = Int64(text) else {
        throw BitTorrentError("Invalid bencode integer at \(idx)")
      }
      return (.integer(val), end + 1)
    case UInt8(ascii: "l"):
      var list: [BencodeValue] = []
      var cur = idx + 1
      while cur < buf.count && buf[cur] != UInt8(ascii: "e") {
        let item = try decode(buf, cur, depth: depth + 1)
        list.append(item.value)
        cur = item.next
      }
      guard cur < buf.count else { throw BitTorrentError("Unexpected end of bencoded data") }
      return (.list(list), cur + 1)
    case UInt8(ascii: "d"):
      var dict: [String: BencodeValue] = [:]
      var cur = idx + 1
      while cur < buf.count && buf[cur] != UInt8(ascii: "e") {
        let keyRes = try decode(buf, cur, depth: depth + 1)
        let valRes = try decode(buf, keyRes.next, depth: depth + 1)
        if let key = keyRes.value.stringValue { dict[key] = valRes.value }
        cur = valRes.next
      }
      guard cur < buf.count else { throw BitTorrentError("Unexpected end of bencoded data") }
      return (.dictionary(dict), cur + 1)
    case UInt8(ascii: "0")...UInt8(ascii: "9"):
      let colon = try indexOf(buf, UInt8(ascii: ":"), from: idx)
      let text = String(decoding: buf[idx..<colon], as: UTF8.self)
      guard let len = Int(text), len >= 0 else {
        throw BitTorrentError("Invalid bencode length at \(idx)")
      }
      let start = colon + 1
      guard start + len <= buf.count else {
        throw BitTorrentError("Unexpected end of bencoded data")
      }
      return (.bytes(Array(buf[start..<(start + len)])), start + len)
    default:
      throw BitTorrentError("Invalid bencode token at \(idx)")
    }
  }

  public static func encode(_ value: BencodeValue) -> [UInt8] {
    var out: [UInt8] = []
    encode(value, into: &out)
    return out
  }

  private static func encode(_ value: BencodeValue, into out: inout [UInt8]) {
    switch value {
    case .integer(let v):
      out.append(UInt8(ascii: "i"))
      out.append(contentsOf: Array(String(v).utf8))
      out.append(UInt8(ascii: "e"))
    case .bytes(let b):
      out.append(contentsOf: Array(String(b.count).utf8))
      out.append(UInt8(ascii: ":"))
      out.append(contentsOf: b)
    case .list(let l):
      out.append(UInt8(ascii: "l"))
      for item in l { encode(item, into: &out) }
      out.append(UInt8(ascii: "e"))
    case .dictionary(let d):
      out.append(UInt8(ascii: "d"))
      // Keys must be sorted as raw byte strings.
      let keys = d.keys.sorted { Array($0.utf8).lexicographicallyPrecedes(Array($1.utf8)) }
      for key in keys {
        encode(.bytes(Array(key.utf8)), into: &out)
        encode(d[key]!, into: &out)
      }
      out.append(UInt8(ascii: "e"))
    }
  }

  /// Byte range of the raw `info` value inside a top-level `.torrent` dictionary.
  public static func infoSpan(in buf: [UInt8]) throws -> Range<Int>? {
    guard !buf.isEmpty, buf[0] == UInt8(ascii: "d") else { return nil }
    var cur = 1
    while cur < buf.count && buf[cur] != UInt8(ascii: "e") {
      let keyRes = try decode(buf, from: cur)
      let valStart = keyRes.next
      let valRes = try decode(buf, from: valStart)
      if keyRes.value.stringValue == "info" {
        return valStart..<valRes.next
      }
      cur = valRes.next
    }
    return nil
  }

  private static func indexOf(_ buf: [UInt8], _ target: UInt8, from: Int) throws -> Int {
    var i = from
    while i < buf.count {
      if buf[i] == target { return i }
      i += 1
    }
    throw BitTorrentError("Missing terminator in bencoded stream")
  }
}

// MARK: - Hash / hex helpers

public enum TorrentHash {
  public static func sha1(_ bytes: [UInt8]) -> [UInt8] {
    Array(Insecure.SHA1.hash(data: bytes))
  }

  public static func hex(_ bytes: [UInt8]) -> String {
    let digits = Array("0123456789abcdef".utf8)
    var out = [UInt8]()
    out.reserveCapacity(bytes.count * 2)
    for b in bytes {
      out.append(digits[Int(b >> 4)])
      out.append(digits[Int(b & 0x0F)])
    }
    return String(decoding: out, as: UTF8.self)
  }

  /// Parses an even-length hex string; returns nil on any invalid character.
  public static func bytes(fromHex hex: String) -> [UInt8]? {
    let chars = Array(hex.utf8)
    guard chars.count % 2 == 0 else { return nil }
    func nibble(_ c: UInt8) -> UInt8? {
      switch c {
      case UInt8(ascii: "0")...UInt8(ascii: "9"): return c - UInt8(ascii: "0")
      case UInt8(ascii: "a")...UInt8(ascii: "f"): return c - UInt8(ascii: "a") + 10
      case UInt8(ascii: "A")...UInt8(ascii: "F"): return c - UInt8(ascii: "A") + 10
      default: return nil
      }
    }
    var out = [UInt8]()
    out.reserveCapacity(chars.count / 2)
    var i = 0
    while i < chars.count {
      guard let hi = nibble(chars[i]), let lo = nibble(chars[i + 1]) else { return nil }
      out.append(hi << 4 | lo)
      i += 2
    }
    return out
  }

  /// RFC 4648 base32 (used by 32-char magnet `btih` hashes).
  static func bytes(fromBase32 text: String) -> [UInt8]? {
    let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".utf8)
    var buffer: UInt32 = 0
    var bits = 0
    var out = [UInt8]()
    for c in text.uppercased().utf8 {
      guard let v = alphabet.firstIndex(of: c) else { return nil }
      buffer = (buffer << 5) | UInt32(v)
      bits += 5
      if bits >= 8 {
        bits -= 8
        out.append(UInt8((buffer >> UInt32(bits)) & 0xFF))
      }
    }
    return out
  }
}

// MARK: - Magnet links

/// Parsed `magnet:?` URI.
public struct MagnetLink: Equatable, Sendable {
  /// Lowercase 40-char hex info hash, if the link carried a valid `xt=urn:btih:`.
  public var infoHash: String?
  /// Display name (`dn`).
  public var name: String?
  /// Tracker URLs (`tr`), in order of appearance, without duplicates.
  public var trackers: [String]

  public init(infoHash: String?, name: String?, trackers: [String]) {
    self.infoHash = infoHash
    self.name = name
    self.trackers = trackers
  }

  /// Returns nil when `uri` is not a `magnet:?` link.
  public static func parse(_ uri: String) -> MagnetLink? {
    guard uri.hasPrefix("magnet:?") else { return nil }
    var link = MagnetLink(infoHash: nil, name: nil, trackers: [])
    let query = uri.dropFirst("magnet:?".count)
    for part in query.split(separator: "&", omittingEmptySubsequences: true) {
      guard let eq = part.firstIndex(of: "="), eq != part.startIndex else { continue }
      let key = String(part[part.startIndex..<eq])
      let raw = String(part[part.index(after: eq)...])
      // URLDecoder semantics: '+' is a space.
      let value = raw.replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? raw
      if key == "xt" && value.hasPrefix("urn:btih:") {
        let hash = value.dropFirst("urn:btih:".count).trimmingCharacters(in: .whitespaces)
        if hash.count == 40, TorrentHash.bytes(fromHex: hash) != nil {
          link.infoHash = hash.lowercased()
        } else if hash.count == 32, let b = TorrentHash.bytes(fromBase32: hash), b.count == 20 {
          link.infoHash = TorrentHash.hex(b)
        }
      } else if key == "tr" && !value.isEmpty {
        if !link.trackers.contains(value) { link.trackers.append(value) }
      } else if key == "dn" && !value.isEmpty {
        link.name = value
      }
    }
    return link
  }
}

// MARK: - Metainfo

/// Immutable description of a torrent's `info` dictionary.
public struct TorrentMetainfo: Sendable {
  public struct File: Equatable, Sendable {
    public let index: Int
    /// Path relative to the download directory (always starts with the sanitized torrent name).
    public let relativePath: String
    /// Byte offset of this file within the concatenated torrent payload.
    public let offset: Int64
    public let length: Int64

    public init(index: Int, relativePath: String, offset: Int64, length: Int64) {
      self.index = index
      self.relativePath = relativePath
      self.offset = offset
      self.length = length
    }
  }

  /// Overlap of one piece with one file.
  public struct PieceFileSpan: Equatable, Sendable {
    public let fileIndex: Int
    /// Offset within the file.
    public let fileOffset: Int64
    /// Offset within the piece buffer.
    public let pieceOffset: Int
    public let length: Int

    public init(fileIndex: Int, fileOffset: Int64, pieceOffset: Int, length: Int) {
      self.fileIndex = fileIndex
      self.fileOffset = fileOffset
      self.pieceOffset = pieceOffset
      self.length = length
    }
  }

  public let infoHash: [UInt8]
  public let name: String
  public let pieceLength: Int
  /// Concatenated 20-byte SHA-1 piece hashes.
  public let pieceHashes: [UInt8]
  public let totalLength: Int64
  public let files: [File]
  /// Trackers from `announce` / `announce-list` (only when parsed from a `.torrent` file).
  public let trackers: [String]

  public var numPieces: Int { pieceHashes.count / 20 }
  public var infoHashHex: String { TorrentHash.hex(infoHash) }

  /// Parses a complete `.torrent` file; the info hash is the SHA-1 of the raw `info` bytes.
  public init(torrentFile bytes: [UInt8]) throws {
    guard let root = (try? Bencode.decode(bytes))?.dictionaryValue else {
      throw BitTorrentError("Invalid .torrent file")
    }
    var trackers: [String] = []
    func addTracker(_ s: String?) {
      if let s, !s.isEmpty, !trackers.contains(s) { trackers.append(s) }
    }
    addTracker(root["announce"]?.stringValue)
    for tier in root["announce-list"]?.listValue ?? [] {
      for u in tier.listValue ?? [] { addTracker(u.stringValue) }
    }
    guard let span = try Bencode.infoSpan(in: bytes) else {
      throw BitTorrentError("Missing info dictionary in .torrent")
    }
    let rawInfo = Array(bytes[span])
    try self.init(infoDictionary: rawInfo, infoHash: TorrentHash.sha1(rawInfo), trackers: trackers)
  }

  public init(torrentFile data: Data) throws {
    try self.init(torrentFile: [UInt8](data))
  }

  /// Parses a raw bencoded `info` dictionary (e.g. fetched via `ut_metadata`).
  public init(infoDictionary rawInfo: [UInt8], infoHash: [UInt8]? = nil, trackers: [String] = [])
    throws
  {
    guard let info = try Bencode.decode(rawInfo).dictionaryValue else {
      throw BitTorrentError("Invalid info dictionary")
    }
    var name = info["name.utf-8"]?.stringValue ?? ""
    if name.isEmpty { name = info["name"]?.stringValue ?? "" }
    if name.isEmpty { name = "download" }
    name = TorrentMetainfo.sanitizeSegment(name)
    let pieceLen = Int(info["piece length"]?.integerValue ?? 0)
    guard pieceLen > 0, let pieces = info["pieces"]?.bytesValue, pieces.count % 20 == 0 else {
      throw BitTorrentError("Invalid piece length or pieces hash table")
    }
    var files: [File] = []
    var offset: Int64 = 0
    if let list = info["files"]?.listValue {
      var idx = 0
      for item in list {
        guard let fm = item.dictionaryValue else { continue }
        let len = max(0, fm["length"]?.integerValue ?? 0)
        let pathList = fm["path.utf-8"]?.listValue ?? fm["path"]?.listValue ?? []
        var path = name
        for seg in pathList {
          if let s = seg.stringValue, !s.isEmpty {
            path += "/" + TorrentMetainfo.sanitizeSegment(s)
          }
        }
        files.append(File(index: idx, relativePath: path, offset: offset, length: len))
        idx += 1
        offset += len
      }
    } else {
      let len = max(0, info["length"]?.integerValue ?? 0)
      files.append(File(index: 0, relativePath: name, offset: 0, length: len))
      offset = len
    }
    self.infoHash = infoHash ?? TorrentHash.sha1(rawInfo)
    self.name = name
    self.pieceLength = pieceLen
    self.pieceHashes = pieces
    self.totalLength = offset
    self.files = files
    self.trackers = trackers
  }

  /// Replaces path-hostile characters so every segment stays inside the download directory.
  public static func sanitizeSegment(_ s: String) -> String {
    var scalars = String.UnicodeScalarView()
    for u in s.unicodeScalars {
      if u.value < 0x20 || "\\/:*?\"<>|".unicodeScalars.contains(u) {
        scalars.append("_")
      } else {
        scalars.append(u)
      }
    }
    let cleaned = String(scalars).trimmingCharacters(in: .whitespaces)
    return cleaned.isEmpty || cleaned == "." || cleaned == ".." ? "_" : cleaned
  }

  public func pieceSize(_ index: Int) -> Int {
    if index < numPieces - 1 { return pieceLength }
    let rem = totalLength - Int64(index) * Int64(pieceLength)
    return Int(max(0, min(rem, Int64(pieceLength))))
  }

  /// Inclusive range of pieces covering file `fileIndex` (nil for empty files).
  public func pieceRange(forFile fileIndex: Int) -> ClosedRange<Int>? {
    guard fileIndex >= 0, fileIndex < files.count, numPieces > 0 else { return nil }
    let f = files[fileIndex]
    guard f.length > 0 else { return nil }
    let first = Int(f.offset / Int64(pieceLength))
    let last = min(numPieces - 1, Int((f.offset + f.length - 1) / Int64(pieceLength)))
    guard first <= last else { return nil }
    return first...last
  }

  /// Every file overlapping piece `index`, with the byte ranges to copy.
  public func spans(forPiece index: Int) -> [PieceFileSpan] {
    let pieceStart = Int64(index) * Int64(pieceLength)
    let pieceEnd = pieceStart + Int64(pieceSize(index))
    var out: [PieceFileSpan] = []
    for f in files {
      let fStart = f.offset
      let fEnd = fStart + f.length
      if fEnd <= pieceStart || fStart >= pieceEnd { continue }
      let overlapStart = max(pieceStart, fStart)
      let overlapEnd = min(pieceEnd, fEnd)
      out.append(
        PieceFileSpan(
          fileIndex: f.index, fileOffset: overlapStart - fStart,
          pieceOffset: Int(overlapStart - pieceStart), length: Int(overlapEnd - overlapStart)))
    }
    return out
  }

  /// SHA-1 check of a full piece against the hash table.
  public func verifyPiece(_ index: Int, data: [UInt8]) -> Bool {
    guard index >= 0, index < numPieces else { return false }
    let digest = TorrentHash.sha1(data)
    let pos = index * 20
    return digest[...].elementsEqual(pieceHashes[pos..<(pos + 20)])
  }
}

// MARK: - Download state (piece picker + storage)

/// Mutable per-download piece/file bookkeeping and disk storage. Thread-safe.
public final class TorrentDownloadState: @unchecked Sendable {
  public struct FileStatus: Equatable, Sendable {
    public let index: Int
    public let relativePath: String
    public let sizeBytes: Int64
    public let downloadedBytes: Int64
    public let selected: Bool
  }

  public let metainfo: TorrentMetainfo
  private let lock = NSLock()
  private var selected: [Bool]
  private var fileDownloaded: [Int64]
  private var completed: [Bool]
  private var inflight: [Bool]
  private var wanted: [Bool]
  private let priorityOrder: [Int]
  private var baseDir: String?
  private var allowedRoot: String?

  public init(metainfo: TorrentMetainfo) {
    self.metainfo = metainfo
    let n = metainfo.numPieces
    selected = Array(repeating: true, count: metainfo.files.count)
    fileDownloaded = Array(repeating: 0, count: metainfo.files.count)
    completed = Array(repeating: false, count: n)
    inflight = Array(repeating: false, count: n)
    wanted = Array(repeating: true, count: n)
    var order: [Int] = []
    if n > 0 {
      order.append(0)
      if n > 1 { order.append(n - 1) }
      if n > 2 { order.append(contentsOf: 1..<(n - 1)) }
    }
    priorityOrder = order
  }

  private func withLock<T>(_ body: () throws -> T) rethrows -> T {
    lock.lock()
    defer { lock.unlock() }
    return try body()
  }

  /// Marks exactly `indices` as selected (nil keeps the current selection) and recomputes wanted pieces.
  public func applySelection(_ indices: Set<Int>?) {
    guard let indices else { return }
    withLock {
      for i in wanted.indices { wanted[i] = false }
      for f in metainfo.files {
        selected[f.index] = indices.contains(f.index)
        if selected[f.index], let range = metainfo.pieceRange(forFile: f.index) {
          for p in range { wanted[p] = true }
        }
      }
    }
  }

  public var totalSelectedBytes: Int64 {
    withLock {
      var sum: Int64 = 0
      for f in metainfo.files where selected[f.index] { sum += f.length }
      return sum
    }
  }

  public var isComplete: Bool {
    withLock {
      for i in wanted.indices where wanted[i] && !completed[i] { return false }
      return true
    }
  }

  public var wantedPieces: [Bool] { withLock { wanted } }
  public var completedPieces: [Bool] { withLock { completed } }

  public func isPieceCompleted(_ index: Int) -> Bool {
    withLock { index >= 0 && index < completed.count && completed[index] }
  }

  public var fileStatuses: [FileStatus] {
    withLock {
      metainfo.files.map {
        FileStatus(
          index: $0.index, relativePath: $0.relativePath, sizeBytes: $0.length,
          downloadedBytes: fileDownloaded[$0.index], selected: selected[$0.index])
      }
    }
  }

  /// Rarest-first is not attempted: first & last pieces go first (playback headers), then in order.
  /// Falls back to an in-flight piece (endgame) when nothing else this peer has is free.
  public func claimNextPiece(peerHas: [Bool]) -> Int? {
    withLock {
      func has(_ i: Int) -> Bool { i < peerHas.count && peerHas[i] }
      for idx in priorityOrder where wanted[idx] && !completed[idx] && !inflight[idx] && has(idx) {
        inflight[idx] = true
        return idx
      }
      for idx in priorityOrder where wanted[idx] && !completed[idx] && has(idx) {
        return idx
      }
      return nil
    }
  }

  public func releasePiece(_ index: Int) {
    withLock {
      if index >= 0 && index < inflight.count { inflight[index] = false }
    }
  }

  private func diskPath(_ file: TorrentMetainfo.File, baseDir: String) -> String {
    (baseDir as NSString).appendingPathComponent(file.relativePath)
  }

  /// Creates directories under `baseDir` and verifies pieces already on disk (resume). When
  /// `allowedRoot` is set, verifies `baseDir` and every output file stay strictly inside
  /// `allowedRoot` (and `baseDir`) with no symlink escapes. Returns the number of selected bytes
  /// found complete.
  @discardableResult
  public func prepareFiles(baseDir: String, allowedRoot: String? = nil) throws -> Int64 {
    let effectiveBaseDir: String
    if let allowedRoot {
      effectiveBaseDir = try BitTorrentEngine.validateTargetDirectory(
        baseDir, allowedRoot: allowedRoot)
    } else {
      effectiveBaseDir = baseDir
    }
    withLock {
      self.baseDir = effectiveBaseDir
      self.allowedRoot = allowedRoot
    }
    let fm = FileManager.default
    for f in metainfo.files {
      let path = diskPath(f, baseDir: effectiveBaseDir)
      try BitTorrentEngine.validateOutputPath(
        path, baseDir: effectiveBaseDir, allowedRoot: allowedRoot)
      let parent = (path as NSString).deletingLastPathComponent
      if !fm.fileExists(atPath: parent) {
        try fm.createDirectory(atPath: parent, withIntermediateDirectories: true)
      }
    }
    var total: Int64 = 0
    for p in 0..<metainfo.numPieces {
      if let existing = readPieceFromDisk(p, baseDir: effectiveBaseDir),
        metainfo.verifyPiece(p, data: existing)
      {
        withLock { completed[p] = true }
        total += accountPieceBytes(p)
      }
    }
    return total
  }

  private func readPieceFromDisk(_ index: Int, baseDir: String) -> [UInt8]? {
    let size = metainfo.pieceSize(index)
    var buf = [UInt8](repeating: 0, count: size)
    let fm = FileManager.default
    for span in metainfo.spans(forPiece: index) {
      let path = diskPath(metainfo.files[span.fileIndex], baseDir: baseDir)
      guard let attrs = try? fm.attributesOfItem(atPath: path),
        let fileSize = (attrs[.size] as? NSNumber)?.int64Value,
        fileSize >= span.fileOffset + Int64(span.length),
        let handle = FileHandle(forReadingAtPath: path)
      else { return nil }
      defer { try? handle.close() }
      do {
        try handle.seek(toOffset: UInt64(span.fileOffset))
        guard let data = try handle.read(upToCount: span.length), data.count == span.length else {
          return nil
        }
        buf.replaceSubrange(span.pieceOffset..<(span.pieceOffset + span.length), with: data)
      } catch {
        return nil
      }
    }
    return buf
  }

  /// Verifies `data` against the piece hash and writes it into every overlapping selected file.
  /// Returns `nil` on hash mismatch, otherwise the number of newly downloaded (selected) bytes.
  public func verifyAndWritePiece(_ index: Int, data: [UInt8]) throws -> Int64? {
    guard metainfo.verifyPiece(index, data: data) else { return nil }
    lock.lock()
    if completed[index] {
      lock.unlock()
      return 0
    }
    guard let baseDir else {
      lock.unlock()
      throw BitTorrentError("Storage not prepared")
    }
    let allowedRoot = self.allowedRoot
    do {
      let fm = FileManager.default
      for span in metainfo.spans(forPiece: index) where selected[span.fileIndex] {
        let path = diskPath(metainfo.files[span.fileIndex], baseDir: baseDir)
        try BitTorrentEngine.validateOutputPath(
          path, baseDir: baseDir, allowedRoot: allowedRoot)
        let parent = (path as NSString).deletingLastPathComponent
        if !fm.fileExists(atPath: parent) {
          try fm.createDirectory(atPath: parent, withIntermediateDirectories: true)
        }
        if !fm.fileExists(atPath: path) {
          guard fm.createFile(atPath: path, contents: nil) else {
            throw BitTorrentError("Cannot create file: \(path)")
          }
        }
        guard let handle = FileHandle(forWritingAtPath: path) else {
          throw BitTorrentError("Cannot open file: \(path)")
        }
        defer { try? handle.close() }
        try handle.seek(toOffset: UInt64(span.fileOffset))
        try handle.write(
          contentsOf: Data(data[span.pieceOffset..<(span.pieceOffset + span.length)]))
      }
      completed[index] = true
      inflight[index] = false
    } catch {
      lock.unlock()
      throw error
    }
    lock.unlock()
    return accountPieceBytes(index)
  }

  private func accountPieceBytes(_ index: Int) -> Int64 {
    withLock {
      var total: Int64 = 0
      for span in metainfo.spans(forPiece: index) where selected[span.fileIndex] {
        fileDownloaded[span.fileIndex] += Int64(span.length)
        total += Int64(span.length)
      }
      return total
    }
  }
}

// MARK: - Tracker protocol helpers

/// IPv4/IPv6 peer endpoint.
public struct PeerAddress: Hashable, Sendable, CustomStringConvertible {
  public let host: String
  public let port: UInt16

  public init(host: String, port: UInt16) {
    self.host = host
    self.port = port
  }

  public var description: String { "\(host):\(port)" }
}

/// Pure encoders/decoders for HTTP & UDP (BEP 15) tracker announces.
public enum TrackerProtocol {
  public static let udpProtocolId: UInt64 = 0x417_2710_1980
  public static let listenPort: UInt16 = 6881
  public static let numWant: UInt32 = 50

  /// Percent-encodes raw bytes (RFC 3986 unreserved characters kept as-is, uppercase hex).
  public static func urlEncodeBytes(_ bytes: [UInt8]) -> String {
    var s = ""
    s.reserveCapacity(bytes.count * 3)
    let hex = Array("0123456789ABCDEF")
    for v in bytes {
      let c = Character(Unicode.Scalar(v))
      if (v >= 0x61 && v <= 0x7A) || (v >= 0x41 && v <= 0x5A) || (v >= 0x30 && v <= 0x39)
        || c == "." || c == "-" || c == "_" || c == "~"
      {
        s.append(c)
      } else {
        s.append("%")
        s.append(hex[Int(v >> 4)])
        s.append(hex[Int(v & 0x0F)])
      }
    }
    return s
  }

  public static func httpAnnounceURL(
    tracker: String, infoHash: [UInt8], peerId: [UInt8], downloaded: Int64, left: Int64
  ) -> String {
    let sep = tracker.contains("?") ? "&" : "?"
    return tracker + sep
      + "info_hash=" + urlEncodeBytes(infoHash)
      + "&peer_id=" + urlEncodeBytes(peerId)
      + "&port=\(listenPort)&uploaded=0&downloaded=\(downloaded)"
      + "&left=\(max(0, left))"
      + "&compact=1&numwant=\(numWant)"
  }

  /// Decodes a bencoded HTTP tracker response (compact or dictionary peer list).
  public static func parseHTTPAnnounceResponse(_ body: [UInt8]) throws -> [PeerAddress] {
    guard let dict = try Bencode.decode(body).dictionaryValue else { return [] }
    if let reason = dict["failure reason"]?.stringValue {
      throw BitTorrentError("Tracker failure: \(reason)")
    }
    switch dict["peers"] {
    case .bytes(let b)?:
      return parseCompactPeers(b)
    case .list(let l)?:
      return l.compactMap { item in
        guard let ip = item["ip"]?.stringValue, let port = item["port"]?.integerValue,
          port > 0, port <= 65535
        else { return nil }
        return PeerAddress(host: ip, port: UInt16(port))
      }
    default:
      return []
    }
  }

  /// 6-byte (IPv4 + big-endian port) compact peer list; zero ports are skipped.
  public static func parseCompactPeers(_ buf: [UInt8]) -> [PeerAddress] {
    var out: [PeerAddress] = []
    var i = 0
    while i + 6 <= buf.count {
      let port = UInt16(buf[i + 4]) << 8 | UInt16(buf[i + 5])
      if port > 0 {
        out.append(
          PeerAddress(host: "\(buf[i]).\(buf[i + 1]).\(buf[i + 2]).\(buf[i + 3])", port: port))
      }
      i += 6
    }
    return out
  }

  public static func udpConnectRequest(transactionId: UInt32) -> [UInt8] {
    var b: [UInt8] = []
    b.appendBE(udpProtocolId)
    b.appendBE(UInt32(0))
    b.appendBE(transactionId)
    return b
  }

  /// Returns the connection id when `resp` is a valid connect response for `transactionId`.
  public static func parseUDPConnectResponse(_ resp: [UInt8], transactionId: UInt32) -> UInt64? {
    guard resp.count >= 16, resp.readBE32(0) == 0, resp.readBE32(4) == transactionId else {
      return nil
    }
    return resp.readBE64(8)
  }

  public static func udpAnnounceRequest(
    connectionId: UInt64, transactionId: UInt32, infoHash: [UInt8], peerId: [UInt8],
    downloaded: Int64, left: Int64, key: UInt32
  ) -> [UInt8] {
    var b: [UInt8] = []
    b.reserveCapacity(98)
    b.appendBE(connectionId)
    b.appendBE(UInt32(1))  // action: announce
    b.appendBE(transactionId)
    b.append(contentsOf: infoHash.prefix(20))
    b.append(contentsOf: peerId.prefix(20))
    b.appendBE(UInt64(bitPattern: downloaded))
    b.appendBE(UInt64(bitPattern: max(0, left)))
    b.appendBE(UInt64(0))  // uploaded
    b.appendBE(UInt32(0))  // event: none
    b.appendBE(UInt32(0))  // ip: default
    b.appendBE(key)
    b.appendBE(numWant)
    b.appendBE(listenPort)
    return b
  }

  /// Returns peers when `resp` is a valid announce response for `transactionId`.
  public static func parseUDPAnnounceResponse(_ resp: [UInt8], transactionId: UInt32)
    -> [PeerAddress]?
  {
    guard resp.count >= 20, resp.readBE32(0) == 1, resp.readBE32(4) == transactionId else {
      return nil
    }
    return parseCompactPeers(Array(resp[20...]))
  }
}

extension Array where Element == UInt8 {
  fileprivate mutating func appendBE(_ v: UInt64) {
    for shift in stride(from: 56, through: 0, by: -8) {
      append(UInt8(truncatingIfNeeded: v >> UInt64(shift)))
    }
  }

  fileprivate mutating func appendBE(_ v: UInt32) {
    for shift in stride(from: 24, through: 0, by: -8) {
      append(UInt8(truncatingIfNeeded: v >> UInt32(shift)))
    }
  }

  fileprivate mutating func appendBE(_ v: UInt16) {
    append(UInt8(truncatingIfNeeded: v >> 8))
    append(UInt8(truncatingIfNeeded: v))
  }

  fileprivate func readBE32(_ at: Int) -> UInt32 {
    var v: UInt32 = 0
    for i in 0..<4 { v = v << 8 | UInt32(self[at + i]) }
    return v
  }

  fileprivate func readBE64(_ at: Int) -> UInt64 {
    var v: UInt64 = 0
    for i in 0..<8 { v = v << 8 | UInt64(self[at + i]) }
    return v
  }
}

// MARK: - Wire protocol helpers

/// Pure peer-wire message encoders (exposed for tests).
public enum PeerWire {
  public static let blockSize = 16384
  public static let maxInflight = 16
  static let protocolName = Array("BitTorrent protocol".utf8)

  public static func handshake(infoHash: [UInt8], peerId: [UInt8], extensionProtocol: Bool)
    -> [UInt8]
  {
    var b: [UInt8] = [19]
    b.append(contentsOf: protocolName)
    var reserved = [UInt8](repeating: 0, count: 8)
    if extensionProtocol { reserved[5] = 0x10 }
    b.append(contentsOf: reserved)
    b.append(contentsOf: infoHash)
    b.append(contentsOf: peerId)
    return b
  }

  public static func interested() -> [UInt8] { [0, 0, 0, 1, 2] }

  public static func request(piece: Int, begin: Int, length: Int) -> [UInt8] {
    var b: [UInt8] = []
    b.appendBE(UInt32(13))
    b.append(6)
    b.appendBE(UInt32(piece))
    b.appendBE(UInt32(begin))
    b.appendBE(UInt32(length))
    return b
  }

  public static func extended(id: UInt8, body: [UInt8]) -> [UInt8] {
    var b: [UInt8] = []
    b.appendBE(UInt32(2 + body.count))
    b.append(20)
    b.append(id)
    b.append(contentsOf: body)
    return b
  }

  /// Sets bits from a BEP 3 bitfield payload (MSB first) into `has`.
  public static func applyBitfield(_ bf: [UInt8], to has: inout [Bool]) {
    for i in has.indices {
      let byteIdx = i >> 3
      let bitIdx = 7 - (i & 7)
      if byteIdx < bf.count && (bf[byteIdx] >> UInt8(bitIdx)) & 1 != 0 { has[i] = true }
    }
  }
}

// MARK: - POSIX sockets

/// Blocking TCP socket with buffered reads; `shutdown()` may be called from any thread to abort I/O.
final class TCPSocket: @unchecked Sendable {
  private let fd: Int32
  private let stateLock = NSLock()
  private var closed = false
  private var readBuf = [UInt8](repeating: 0, count: 65536)
  private var readStart = 0
  private var readEnd = 0
  private var writeBuf: [UInt8] = []

  private init(fd: Int32) {
    self.fd = fd
  }

  /// Resolves `host` and connects with a timeout, polling `isCancelled` every 250 ms.
  static func connect(
    host: String, port: UInt16, timeoutMs: Int, isCancelled: () -> Bool = { false }
  ) throws -> TCPSocket {
    var hints = addrinfo()
    hints.ai_family = AF_UNSPEC
    hints.ai_socktype = SOCK_STREAM
    hints.ai_protocol = IPPROTO_TCP
    var res: UnsafeMutablePointer<addrinfo>?
    let rc = getaddrinfo(host, String(port), &hints, &res)
    guard rc == 0, let first = res else { throw BitTorrentError("Cannot resolve \(host)") }
    defer { freeaddrinfo(first) }
    let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000)
    var cursor: UnsafeMutablePointer<addrinfo>? = first
    while let ai = cursor {
      cursor = ai.pointee.ai_next
      if isCancelled() { throw BitTorrentError("Cancelled") }
      let fd = socket(ai.pointee.ai_family, ai.pointee.ai_socktype, ai.pointee.ai_protocol)
      if fd < 0 { continue }
      var one: Int32 = 1
      _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
      _ = setsockopt(fd, Int32(IPPROTO_TCP), TCP_NODELAY, &one, socklen_t(MemoryLayout<Int32>.size))
      let flags = fcntl(fd, F_GETFL, 0)
      _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)
      var ok = Darwin.connect(fd, ai.pointee.ai_addr, ai.pointee.ai_addrlen) == 0
      if !ok && errno == EINPROGRESS {
        while !isCancelled() {
          let remaining = Int(deadline.timeIntervalSinceNow * 1000)
          if remaining <= 0 { break }
          var pfd = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
          let pr = poll(&pfd, 1, Int32(min(250, remaining)))
          if pr > 0 {
            var err: Int32 = 0
            var len = socklen_t(MemoryLayout<Int32>.size)
            _ = getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len)
            ok = err == 0
            break
          }
          if pr < 0 && errno != EINTR { break }
        }
      }
      if ok {
        _ = fcntl(fd, F_SETFL, flags & ~O_NONBLOCK)
        return TCPSocket(fd: fd)
      }
      Darwin.close(fd)
      if Date() >= deadline { break }
    }
    throw BitTorrentError("Connect to \(host):\(port) failed")
  }

  func setTimeout(ms: Int) {
    var tv = timeval(tv_sec: ms / 1000, tv_usec: Int32((ms % 1000) * 1000))
    _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
    _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
  }

  /// Aborts blocked reads/writes (thread-safe, idempotent).
  func shutdown() {
    stateLock.lock()
    defer { stateLock.unlock() }
    if !closed { _ = Darwin.shutdown(fd, SHUT_RDWR) }
  }

  func close() {
    stateLock.lock()
    defer { stateLock.unlock() }
    if !closed {
      closed = true
      Darwin.close(fd)
    }
  }

  private func fill() throws {
    if readStart == readEnd {
      readStart = 0
      readEnd = 0
    } else if readEnd == readBuf.count {
      let pending = readEnd - readStart
      readBuf.withUnsafeMutableBytes { p in
        _ = memmove(p.baseAddress!, p.baseAddress! + readStart, pending)
      }
      readStart = 0
      readEnd = pending
    }
    while true {
      let end = readEnd
      let n = readBuf.withUnsafeMutableBytes { p in
        Darwin.recv(fd, p.baseAddress! + end, p.count - end, 0)
      }
      if n > 0 {
        readEnd += n
        return
      }
      if n == 0 { throw BitTorrentError("Connection closed") }
      if errno == EINTR { continue }
      throw BitTorrentError(errno == EAGAIN ? "Read timed out" : "Read failed (\(errno))")
    }
  }

  func readByte() throws -> UInt8 {
    if readStart == readEnd { try fill() }
    let b = readBuf[readStart]
    readStart += 1
    return b
  }

  func readUInt32() throws -> UInt32 {
    var v: UInt32 = 0
    for _ in 0..<4 { v = v << 8 | UInt32(try readByte()) }
    return v
  }

  func readFully(_ count: Int) throws -> [UInt8] {
    var out = [UInt8](repeating: 0, count: count)
    try readFully(into: &out, offset: 0, count: count)
    return out
  }

  func readFully(into dest: inout [UInt8], offset: Int, count: Int) throws {
    var written = 0
    while written < count {
      if readStart == readEnd { try fill() }
      let n = min(count - written, readEnd - readStart)
      dest.replaceSubrange(
        (offset + written)..<(offset + written + n), with: readBuf[readStart..<(readStart + n)])
      readStart += n
      written += n
    }
  }

  func skip(_ count: Int) throws {
    var remaining = count
    while remaining > 0 {
      if readStart == readEnd { try fill() }
      let n = min(remaining, readEnd - readStart)
      readStart += n
      remaining -= n
    }
  }

  /// Reads until EOF (or `limit` bytes).
  func readToEnd(limit: Int) throws -> [UInt8] {
    var out = Array(readBuf[readStart..<readEnd])
    readStart = readEnd
    while out.count < limit {
      do {
        try fill()
      } catch let e as BitTorrentError where e.message == "Connection closed" {
        break
      }
      out.append(contentsOf: readBuf[readStart..<readEnd])
      readStart = readEnd
    }
    return out
  }

  func write(_ bytes: [UInt8]) {
    writeBuf.append(contentsOf: bytes)
  }

  func flush() throws {
    var sent = 0
    while sent < writeBuf.count {
      let start = sent
      let n = writeBuf.withUnsafeBytes { p in
        Darwin.send(fd, p.baseAddress! + start, p.count - start, 0)
      }
      if n > 0 {
        sent += n
      } else if n < 0 && errno == EINTR {
        continue
      } else {
        writeBuf.removeAll(keepingCapacity: true)
        throw BitTorrentError("Write failed")
      }
    }
    writeBuf.removeAll(keepingCapacity: true)
  }
}

/// Connected UDP socket with a receive timeout.
final class UDPSocket {
  private let fd: Int32

  init(host: String, port: UInt16, timeoutMs: Int) throws {
    var hints = addrinfo()
    hints.ai_family = AF_UNSPEC
    hints.ai_socktype = SOCK_DGRAM
    hints.ai_protocol = IPPROTO_UDP
    var res: UnsafeMutablePointer<addrinfo>?
    guard getaddrinfo(host, String(port), &hints, &res) == 0, let first = res else {
      throw BitTorrentError("Cannot resolve \(host)")
    }
    defer { freeaddrinfo(first) }
    var connected: Int32 = -1
    var cursor: UnsafeMutablePointer<addrinfo>? = first
    while let ai = cursor, connected < 0 {
      cursor = ai.pointee.ai_next
      let candidate = socket(ai.pointee.ai_family, ai.pointee.ai_socktype, ai.pointee.ai_protocol)
      if candidate < 0 { continue }
      if Darwin.connect(candidate, ai.pointee.ai_addr, ai.pointee.ai_addrlen) == 0 {
        connected = candidate
      } else {
        Darwin.close(candidate)
      }
    }
    guard connected >= 0 else { throw BitTorrentError("UDP connect to \(host):\(port) failed") }
    var tv = timeval(tv_sec: timeoutMs / 1000, tv_usec: Int32((timeoutMs % 1000) * 1000))
    _ = setsockopt(connected, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
    self.fd = connected
  }

  deinit {
    Darwin.close(fd)
  }

  func send(_ bytes: [UInt8]) throws {
    let n = bytes.withUnsafeBytes { p in Darwin.send(fd, p.baseAddress!, p.count, 0) }
    if n != bytes.count { throw BitTorrentError("UDP send failed") }
  }

  func receive(maxLength: Int) throws -> [UInt8] {
    var buf = [UInt8](repeating: 0, count: maxLength)
    while true {
      let n = buf.withUnsafeMutableBytes { p in Darwin.recv(fd, p.baseAddress!, p.count, 0) }
      if n >= 0 { return Array(buf[0..<n]) }
      if errno == EINTR { continue }
      throw BitTorrentError("UDP receive failed")
    }
  }
}

// MARK: - HTTP

/// Thread-safe single-value box used to hand results across threads.
final class LockedBox<T>: @unchecked Sendable {
  private let lock = NSLock()
  private var _value: T

  init(_ value: T) {
    _value = value
  }

  var value: T {
    lock.lock()
    defer { lock.unlock() }
    return _value
  }

  func mutate<R>(_ body: (inout T) -> R) -> R {
    lock.lock()
    defer { lock.unlock() }
    return body(&_value)
  }
}

public enum TorrentHTTP {
  static let userAgent = "Kotori/0.1.1"
  static let maxBody = 32 * 1024 * 1024
  private static let session: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    return URLSession(configuration: config)
  }()

  /// GET with up to 5 redirects; plain http uses raw sockets (no ATS), https uses URLSession.
  static func get(
    _ urlString: String, timeoutMs: Int, isCancelled: @escaping () -> Bool = { false }
  ) throws
    -> [UInt8]
  {
    var current = urlString
    for _ in 0..<5 {
      guard let url = URL(string: current), let scheme = url.scheme?.lowercased() else {
        throw BitTorrentError("Invalid URL: \(current)")
      }
      if scheme == "https" {
        return try getViaURLSession(url, timeoutMs: timeoutMs)
      }
      guard scheme == "http" else { throw BitTorrentError("Unsupported URL scheme: \(current)") }
      let (code, headers, body) = try rawHTTPGet(
        url, timeoutMs: timeoutMs, isCancelled: isCancelled)
      if [301, 302, 303, 307, 308].contains(code) {
        guard let loc = headers["location"], let next = URL(string: loc, relativeTo: url) else {
          throw BitTorrentError("Redirect without Location header")
        }
        current = next.absoluteString
        continue
      }
      if code < 200 || code >= 300 { throw BitTorrentError("HTTP \(code) from \(current)") }
      return body
    }
    throw BitTorrentError("Too many redirects: \(urlString)")
  }

  private static func getViaURLSession(_ url: URL, timeoutMs: Int) throws -> [UInt8] {
    var req = URLRequest(
      url: url, cachePolicy: .reloadIgnoringLocalCacheData,
      timeoutInterval: Double(timeoutMs) / 1000)
    req.setValue(userAgent, forHTTPHeaderField: "User-Agent")
    let box = LockedBox<(Data?, URLResponse?, Error?)?>(nil)
    let sem = DispatchSemaphore(value: 0)
    let task = session.dataTask(with: req) { data, resp, err in
      box.mutate { $0 = (data, resp, err) }
      sem.signal()
    }
    task.resume()
    if sem.wait(timeout: .now() + .milliseconds(timeoutMs * 2)) == .timedOut {
      task.cancel()
      throw BitTorrentError("Request timed out: \(url.absoluteString)")
    }
    guard let result = box.value else { throw BitTorrentError("No response") }
    let (data, resp, err) = result
    if let err { throw BitTorrentError(err.localizedDescription) }
    let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
    if code < 200 || code >= 300 {
      throw BitTorrentError("HTTP \(code) from \(resp?.url?.absoluteString ?? url.absoluteString)")
    }
    return [UInt8](data ?? Data())
  }

  /// Minimal HTTP/1.0 client over a POSIX socket.
  static func rawHTTPGet(_ url: URL, timeoutMs: Int, isCancelled: () -> Bool) throws
    -> (Int, [String: String], [UInt8])
  {
    guard let host = url.host, !host.isEmpty else { throw BitTorrentError("Invalid URL: \(url)") }
    let port = url.port ?? 80
    guard port > 0 && port <= 65535 else { throw BitTorrentError("Invalid port in \(url)") }
    let comps = URLComponents(url: url, resolvingAgainstBaseURL: true)
    var path = comps?.percentEncodedPath ?? ""
    if path.isEmpty { path = "/" }
    if let q = comps?.percentEncodedQuery { path += "?" + q }
    let sock = try TCPSocket.connect(
      host: host, port: UInt16(port), timeoutMs: timeoutMs, isCancelled: isCancelled)
    defer { sock.close() }
    sock.setTimeout(ms: timeoutMs)
    let hostHeader = url.port != nil ? "\(host):\(port)" : host
    let request =
      "GET \(path) HTTP/1.0\r\nHost: \(hostHeader)\r\nUser-Agent: \(userAgent)\r\n"
      + "Accept-Encoding: identity\r\nConnection: close\r\n\r\n"
    sock.write(Array(request.utf8))
    try sock.flush()
    let raw = try sock.readToEnd(limit: maxBody)
    return try parseHTTPResponse(raw)
  }

  public static func parseHTTPResponse(_ raw: [UInt8]) throws
    -> (status: Int, headers: [String: String], body: [UInt8])
  {
    let sep: [UInt8] = [13, 10, 13, 10]
    var headerEnd = -1
    if raw.count >= 4 {
      for i in 0...(raw.count - 4) where raw[i] == 13 && Array(raw[i..<(i + 4)]) == sep {
        headerEnd = i
        break
      }
    }
    guard headerEnd >= 0 else { throw BitTorrentError("Malformed HTTP response") }
    let headerText = String(decoding: raw[0..<headerEnd], as: UTF8.self)
    var lines = headerText.components(separatedBy: "\r\n")
    let statusLine = lines.removeFirst()
    let parts = statusLine.split(separator: " ")
    guard parts.count >= 2, let code = Int(parts[1]) else {
      throw BitTorrentError("Malformed HTTP status")
    }
    var headers: [String: String] = [:]
    for line in lines {
      guard let colon = line.firstIndex(of: ":") else { continue }
      let k = line[line.startIndex..<colon].lowercased().trimmingCharacters(in: .whitespaces)
      let v = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      headers[k] = v
    }
    var body = Array(raw[(headerEnd + 4)...])
    if headers["transfer-encoding"]?.lowercased().contains("chunked") == true {
      body = try decodeChunked(body)
    }
    return (code, headers, body)
  }

  public static func decodeChunked(_ data: [UInt8]) throws -> [UInt8] {
    var out: [UInt8] = []
    var i = 0
    while i < data.count {
      var lineEnd = i
      while lineEnd + 1 < data.count && !(data[lineEnd] == 13 && data[lineEnd + 1] == 10) {
        lineEnd += 1
      }
      guard lineEnd + 1 < data.count else { break }
      let sizeText =
        String(decoding: data[i..<lineEnd], as: UTF8.self)
        .split(separator: ";").first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
      guard let size = Int(sizeText, radix: 16) else {
        throw BitTorrentError("Malformed chunked body")
      }
      if size == 0 { break }
      let start = lineEnd + 2
      guard start + size <= data.count else { throw BitTorrentError("Truncated chunked body") }
      out.append(contentsOf: data[start..<(start + size)])
      i = start + size + 2
    }
    return out
  }
}

// MARK: - Engine

/// Multi-session BitTorrent client. All methods are thread-safe; progress callbacks arrive on
/// background threads.
public final class BitTorrentEngine: @unchecked Sendable {
  public static let defaultTrackers: [String] = [
    "http://nyaa.tracker.wf:7777/announce",
    "udp://open.stealth.si:80/announce",
    "udp://tracker.opentrackr.org:1337/announce",
    "udp://exodus.desync.com:6969/announce",
    "udp://tracker.torrent.eu.org:451/announce",
  ]

  public struct StartRequest: Sendable {
    public let taskId: String
    public let infoHash: String
    public let magnet: String?
    public let torrentUrl: String?
    public let targetDir: String
    public let maxPeers: Int
    public let fileIndexes: Set<Int>?

    public init(
      taskId: String, infoHash: String, magnet: String?, torrentUrl: String?, targetDir: String,
      maxPeers: Int, fileIndexes: Set<Int>?
    ) {
      self.taskId = taskId
      self.infoHash = infoHash
      self.magnet = magnet
      self.torrentUrl = torrentUrl
      self.targetDir =
        targetDir.hasPrefix("file://") ? String(targetDir.dropFirst("file://".count)) : targetDir
      self.maxPeers = max(4, min(60, maxPeers))
      self.fileIndexes = fileIndexes
    }
  }

  public let defaultTrackerList: [String]
  /// Optional root directory confining all torrent reads, writes, and recursive deletions.
  public let allowedRoot: String?
  /// 20-byte peer id: `-KT0110-` + 12 random alphanumerics.
  public let peerId: [UInt8]
  private let lock = NSLock()
  private var sessions: [String: TorrentSession] = [:]

  public init(
    defaultTrackers: [String] = BitTorrentEngine.defaultTrackers,
    allowedRoot: String? = nil
  ) {
    self.defaultTrackerList = defaultTrackers
    self.allowedRoot = allowedRoot
    self.peerId = BitTorrentEngine.generatePeerId()
  }

  /// Validates that `dir` is a strict proper non-symlink descendant of `allowedRoot` (never
  /// `allowedRoot` itself, never `VibeOTA` or `Library/Preferences`).
  public static func validateTargetDirectory(_ dir: String, allowedRoot: String) throws -> String {
    guard
      let canonical = CapacitorFilesystem.resolveStrictChildDirectory(
        dir, under: URL(fileURLWithPath: allowedRoot))
    else {
      throw BitTorrentError("Target directory is outside allowed root")
    }
    return canonical
  }

  /// Validates that `filePath` is a strict non-symlink descendant of `baseDir` (and of
  /// `allowedRoot` when configured).
  static func validateOutputPath(
    _ filePath: String, baseDir: String, allowedRoot: String?
  ) throws {
    if let allowedRoot {
      _ = try validateTargetDirectory(baseDir, allowedRoot: allowedRoot)
      guard
        CapacitorFilesystem.resolveStrictChildDirectory(
          filePath, under: URL(fileURLWithPath: allowedRoot)) != nil
      else {
        throw BitTorrentError("Output path is outside allowed root")
      }
    }
    guard
      CapacitorFilesystem.resolveStrictChildDirectory(
        filePath, under: URL(fileURLWithPath: baseDir)) != nil
    else {
      throw BitTorrentError("Output path escapes target directory")
    }
  }

  public static func generatePeerId() -> [UInt8] {
    var id = Array("-KT0110-".utf8)
    let chars = Array("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".utf8)
    while id.count < 20 { id.append(chars.randomElement()!) }
    return id
  }

  /// Task ids with an active session.
  public var activeTaskIds: [String] {
    lock.lock()
    defer { lock.unlock() }
    return Array(sessions.keys)
  }

  /// Replaces an existing session with the same taskId. Progress dicts are delivered on background
  /// threads (the callback is `@Sendable`, so it never inherits the caller's actor isolation).
  public func start(
    _ request: StartRequest, onProgress: @escaping @Sendable ([String: Any]) -> Void
  ) {
    let session = TorrentSession(
      request: request, defaultTrackers: defaultTrackerList, allowedRoot: allowedRoot,
      peerId: peerId, onProgress: onProgress,
      onFinished: { [weak self] s in self?.remove(s) })
    lock.lock()
    let existing = sessions.removeValue(forKey: request.taskId)
    sessions[request.taskId] = session
    lock.unlock()
    existing?.stop()
    session.start()
  }

  public func pause(taskId: String) {
    lock.lock()
    let session = sessions.removeValue(forKey: taskId)
    lock.unlock()
    session?.stop()
  }

  /// Stops the session; when `deleteFiles` is true its `targetDir` is removed recursively after
  /// re-verifying containment and symlink safety (never deleting `allowedRoot` itself).
  public func cancel(taskId: String, deleteFiles: Bool) {
    lock.lock()
    let session = sessions.removeValue(forKey: taskId)
    lock.unlock()
    guard let session else { return }
    session.stop()
    if deleteFiles {
      let dir = session.targetDir
      if !dir.isEmpty && dir != "/" {
        if let allowedRoot {
          if let safeDir = CapacitorFilesystem.resolveStrictChildDirectory(
            dir, under: URL(fileURLWithPath: allowedRoot))
          {
            try? FileManager.default.removeItem(atPath: safeDir)
          }
        } else {
          let fm = FileManager.default
          if (try? fm.destinationOfSymbolicLink(atPath: dir)) == nil {
            try? fm.removeItem(atPath: dir)
          }
        }
      }
    }
  }

  /// Updates the selected files of an active session and returns a `downloading` progress dict.
  public func selectFiles(taskId: String, fileIndexes: Set<Int>) throws -> [String: Any] {
    lock.lock()
    let session = sessions[taskId]
    lock.unlock()
    guard let session else { throw BitTorrentError("Torrent session not active: \(taskId)") }
    return session.updateSelectedFiles(fileIndexes)
  }

  private func remove(_ session: TorrentSession) {
    lock.lock()
    defer { lock.unlock() }
    if sessions[session.taskId] === session { sessions.removeValue(forKey: session.taskId) }
  }

  /// Builds a `TorrentProgressEvent` dict (shape identical to the Android `buildEvent`).
  public static func makeProgressEvent(
    taskId: String, status: String, error: String?, speedBps: Int64, downloadedBytes: Int64,
    peers: Int, targetDir: String, state: TorrentDownloadState?
  ) -> [String: Any] {
    var obj: [String: Any] = [
      "taskId": taskId,
      "status": status,
      "downloadedBytes": Int(downloadedBytes),
    ]
    let total = state?.totalSelectedBytes ?? 0
    if total > 0 {
      obj["totalBytes"] = Int(total)
      obj["progress"] = min(1.0, Double(downloadedBytes) / Double(total))
      if speedBps > 0 && downloadedBytes < total {
        obj["etaMs"] = Int((total - downloadedBytes) * 1000 / speedBps)
      }
    } else {
      obj["progress"] = status == "completed" ? 1.0 : 0.0
    }
    obj["speedBps"] = Int(speedBps)
    obj["peers"] = peers
    if let error { obj["error"] = error }
    if let state {
      obj["files"] = state.fileStatuses.map { f -> [String: Any] in
        [
          "index": f.index,
          "path": (targetDir as NSString).appendingPathComponent(f.relativePath),
          "sizeBytes": Int(f.sizeBytes),
          "downloadedBytes": Int(f.downloadedBytes),
          "selected": f.selected,
        ]
      }
    }
    return obj
  }
}

// MARK: - Session

final class TorrentSession: @unchecked Sendable {
  let taskId: String
  let magnet: String
  let torrentUrl: String
  let targetDir: String
  let allowedRoot: String?
  let maxPeers: Int
  private let peerId: [UInt8]
  private let onProgress: @Sendable ([String: Any]) -> Void
  private let onFinished: (TorrentSession) -> Void

  private let lock = NSLock()
  private var _stopped = false
  private var _infoHash: [UInt8]?
  private var _selectedFiles: Set<Int>?
  private var _trackers: [String] = []
  private var activePeers = Set<String>()
  private var openSockets: [ObjectIdentifier: TCPSocket] = [:]
  private var _state: TorrentDownloadState?
  private var _downloaded: Int64 = 0
  private var _window: Int64 = 0

  init(
    request: BitTorrentEngine.StartRequest, defaultTrackers: [String], allowedRoot: String?,
    peerId: [UInt8],
    onProgress: @escaping @Sendable ([String: Any]) -> Void,
    onFinished: @escaping (TorrentSession) -> Void
  ) {
    taskId = request.taskId
    magnet = request.magnet ?? ""
    torrentUrl = request.torrentUrl ?? ""
    targetDir = request.targetDir
    self.allowedRoot = allowedRoot
    maxPeers = request.maxPeers
    self.peerId = peerId
    self.onProgress = onProgress
    self.onFinished = onFinished
    _selectedFiles = request.fileIndexes
    var hashHex = request.infoHash.lowercased()
    for t in defaultTrackers { addTracker(t) }
    if let link = MagnetLink.parse(magnet) {
      if let h = link.infoHash { hashHex = h }
      for t in link.trackers { addTracker(t) }
    }
    if hashHex.count == 40, let bytes = TorrentHash.bytes(fromHex: hashHex) {
      _infoHash = bytes
    }
  }

  // MARK: Locked state accessors

  private func withLock<T>(_ body: () throws -> T) rethrows -> T {
    lock.lock()
    defer { lock.unlock() }
    return try body()
  }

  var isStopped: Bool { withLock { _stopped } }
  private var infoHash: [UInt8]? { withLock { _infoHash } }
  private var downloaded: Int64 { withLock { _downloaded } }
  private var peerCount: Int { withLock { activePeers.count } }

  private func addTracker(_ t: String) {
    withLock {
      if !_trackers.contains(t) { _trackers.append(t) }
    }
  }

  private func addDownloaded(_ bytes: Int64, window: Bool) {
    withLock {
      _downloaded += bytes
      if window { _window += bytes }
    }
  }

  private func takeWindow() -> Int64 {
    withLock {
      let w = _window
      _window = 0
      return w
    }
  }

  private func register(_ s: TCPSocket) -> Bool {
    withLock {
      if _stopped { return false }
      openSockets[ObjectIdentifier(s)] = s
      return true
    }
  }

  private func unregister(_ s: TCPSocket) {
    _ = withLock { openSockets.removeValue(forKey: ObjectIdentifier(s)) }
  }

  // MARK: Lifecycle

  func start() {
    let t = Thread { [self] in self.runLoop() }
    t.name = "kotori.torrent.\(taskId)"
    t.start()
  }

  func stop() {
    let sockets: [TCPSocket] = withLock {
      if _stopped { return [] }
      _stopped = true
      let all = Array(openSockets.values)
      openSockets.removeAll()
      return all
    }
    for s in sockets { s.shutdown() }
  }

  func updateSelectedFiles(_ indices: Set<Int>) -> [String: Any] {
    let state: TorrentDownloadState? = withLock {
      _selectedFiles = indices
      return _state
    }
    state?.applySelection(indices)
    return buildEvent("downloading", nil, 0)
  }

  private func emit(_ status: String, _ error: String?, speed: Int64 = 0) {
    if isStopped { return }
    onProgress(buildEvent(status, error, speed))
  }

  private func buildEvent(_ status: String, _ error: String?, _ speedBps: Int64) -> [String: Any] {
    let (state, dl, peers) = withLock { (_state, _downloaded, activePeers.count) }
    return BitTorrentEngine.makeProgressEvent(
      taskId: taskId, status: status, error: error, speedBps: speedBps, downloadedBytes: dl,
      peers: peers, targetDir: targetDir, state: state)
  }

  private func finish() {
    onFinished(self)
  }

  private func runLoop() {
    do {
      guard !targetDir.isEmpty else { throw BitTorrentError("targetDir is required") }
      if let allowedRoot {
        _ = try BitTorrentEngine.validateTargetDirectory(targetDir, allowedRoot: allowedRoot)
      }
      emit("resolving", nil)
      let resolvedMeta = try resolveMeta()
      if isStopped { return }
      guard let meta = resolvedMeta else {
        emit("failed", "Could not resolve torrent metadata (no peers or .torrent unavailable)")
        finish()
        return
      }
      let state = TorrentDownloadState(metainfo: meta)
      let selection: Set<Int>? = withLock {
        _state = state
        return _selectedFiles
      }
      if let selection { state.applySelection(selection) }
      let existing = try state.prepareFiles(baseDir: targetDir, allowedRoot: allowedRoot)
      addDownloaded(existing, window: false)
      if state.isComplete {
        emit("completed", nil)
        finish()
        return
      }
      emit("downloading", nil)

      var lastReport = Date()
      while !isStopped && !state.isComplete {
        let peers = announceAllTrackers(left: state.totalSelectedBytes - downloaded)
        if isStopped { break }
        for addr in peers {
          if isStopped || state.isComplete { break }
          let key = addr.description
          let admitted: Bool = withLock {
            if activePeers.count >= maxPeers || activePeers.contains(key) { return false }
            activePeers.insert(key)
            return true
          }
          if !admitted { continue }
          let t = Thread { [self] in
            self.runPeer(addr, state)
            _ = self.withLock { self.activePeers.remove(key) }
          }
          t.name = "kotori.torrent.peer"
          t.start()
        }
        // Wait up to 15 s before the next tracker cycle, reporting progress about once a second.
        var tick = 0
        while tick < 30 && !isStopped && !state.isComplete {
          Thread.sleep(forTimeInterval: 0.5)
          tick += 1
          let now = Date()
          let elapsedMs = Int64(now.timeIntervalSince(lastReport) * 1000)
          if elapsedMs >= 1000 {
            let speed = takeWindow() * 1000 / elapsedMs
            lastReport = now
            emit("downloading", nil, speed: speed)
          }
        }
      }
      if !isStopped && state.isComplete {
        emit("completed", nil)
        finish()
      }
    } catch {
      if !isStopped {
        emit("failed", (error as? BitTorrentError)?.message ?? error.localizedDescription)
        finish()
      }
    }
  }

  private func resolveMeta() throws -> TorrentMetainfo? {
    if torrentUrl.hasPrefix("http://") || torrentUrl.hasPrefix("https://") {
      do {
        let bytes = try TorrentHTTP.get(
          torrentUrl, timeoutMs: 25000, isCancelled: { [self] in isStopped })
        let parsed = try TorrentMetainfo(torrentFile: bytes)
        for t in parsed.trackers { addTracker(t) }
        withLock { _infoHash = parsed.infoHash }
        return parsed
      } catch {
        if infoHash == nil { throw error }
      }
    }
    guard let hash = infoHash else {
      throw BitTorrentError("Missing valid torrentUrl or 40-char hex infoHash")
    }
    // Resolve metadata via BEP 9 ut_metadata from peers.
    for _ in 0..<4 {
      if isStopped { break }
      let peers = announceAllTrackers(left: 16384)
      let found = LockedBox<TorrentMetainfo?>(nil)
      let next = LockedBox(0)
      let workers = min(12, peers.count)
      let group = DispatchGroup()
      for _ in 0..<workers {
        group.enter()
        let t = Thread { [self] in
          defer { group.leave() }
          while !self.isStopped && found.value == nil {
            let i = next.mutate { (v: inout Int) -> Int in
              let cur = v
              v += 1
              return cur
            }
            if i >= peers.count { break }
            if let m = self.tryFetchMetadata(from: peers[i], infoHash: hash) {
              found.mutate { if $0 == nil { $0 = m } }
              break
            }
          }
        }
        t.name = "kotori.torrent.meta"
        t.start()
      }
      let deadline = Date().addingTimeInterval(40)
      while Date() < deadline {
        if group.wait(timeout: .now() + .milliseconds(250)) == .success { break }
        if found.value != nil || isStopped { break }
      }
      if let m = found.value { return m }
    }
    return nil
  }

  private func connectPeer(_ addr: PeerAddress, timeoutMs: Int) -> TCPSocket? {
    guard
      let sock = try? TCPSocket.connect(
        host: addr.host, port: addr.port, timeoutMs: timeoutMs, isCancelled: { [self] in isStopped }
      )
    else { return nil }
    guard register(sock) else {
      sock.close()
      return nil
    }
    return sock
  }

  /// Reads the 68-byte handshake reply; returns the peer's reserved bytes when the hash matches.
  private func readHandshake(_ sock: TCPSocket, infoHash: [UInt8]) throws -> [UInt8]? {
    let pstrlen = try sock.readByte()
    if pstrlen != 19 { return nil }
    _ = try sock.readFully(19)
    let reserved = try sock.readFully(8)
    let peerHash = try sock.readFully(20)
    if peerHash != infoHash { return nil }
    _ = try sock.readFully(20)
    return reserved
  }

  private func tryFetchMetadata(from addr: PeerAddress, infoHash: [UInt8]) -> TorrentMetainfo? {
    guard let sock = connectPeer(addr, timeoutMs: 6000) else { return nil }
    defer {
      unregister(sock)
      sock.close()
    }
    do {
      sock.setTimeout(ms: 10000)
      sock.write(PeerWire.handshake(infoHash: infoHash, peerId: peerId, extensionProtocol: true))
      try sock.flush()
      guard let reserved = try readHandshake(sock, infoHash: infoHash), reserved[5] & 0x10 != 0
      else {
        return nil
      }
      sock.write(PeerWire.extended(id: 0, body: Array("d1:md11:ut_metadatai1eee".utf8)))
      try sock.flush()

      var peerUtMetadataId = -1
      var metadataSize = -1
      var metaPieces: [[UInt8]?]? = nil
      var receivedPieces = 0
      let deadline = Date().addingTimeInterval(12)
      while Date() < deadline && !isStopped {
        let len = Int(try sock.readUInt32())
        if len == 0 { continue }
        if len > 2 * 1024 * 1024 { return nil }
        let id = try sock.readByte()
        let payload = try sock.readFully(len - 1)
        if id != 20 || payload.isEmpty { continue }
        let extId = payload[0]
        let body = Array(payload[1...])
        if extId == 0 {
          guard let dict = try Bencode.decode(body).dictionaryValue else { continue }
          if let v = dict["m"]?["ut_metadata"]?.integerValue { peerUtMetadataId = Int(v) }
          if let v = dict["metadata_size"]?.integerValue { metadataSize = Int(v) }
          if peerUtMetadataId > 0 && peerUtMetadataId < 256 && metadataSize > 0
            && metadataSize <= 8 * 1024 * 1024
          {
            let numPieces = (metadataSize + PeerWire.blockSize - 1) / PeerWire.blockSize
            metaPieces = Array(repeating: nil, count: numPieces)
            for p in 0..<numPieces {
              sock.write(
                PeerWire.extended(
                  id: UInt8(peerUtMetadataId), body: Array("d8:msg_typei0e5:piecei\(p)ee".utf8)))
            }
            try sock.flush()
          }
        } else if extId == 1, var pieces = metaPieces {
          let header = try Bencode.decode(body, from: 0)
          let msgType = header.value["msg_type"]?.integerValue ?? -1
          let piece = Int(header.value["piece"]?.integerValue ?? -1)
          if msgType == 1 && piece >= 0 && piece < pieces.count && pieces[piece] == nil {
            pieces[piece] = Array(body[header.next...])
            metaPieces = pieces
            receivedPieces += 1
            if receivedPieces == pieces.count {
              var rawInfo: [UInt8] = []
              rawInfo.reserveCapacity(metadataSize)
              for mp in pieces { rawInfo.append(contentsOf: mp ?? []) }
              if TorrentHash.sha1(rawInfo) == infoHash {
                return try TorrentMetainfo(infoDictionary: rawInfo, infoHash: infoHash)
              }
              return nil
            }
          }
        }
      }
    } catch {}
    return nil
  }

  private func runPeer(_ addr: PeerAddress, _ m: TorrentDownloadState) {
    guard let infoHash, let sock = connectPeer(addr, timeoutMs: 7000) else { return }
    var currentPiece = -1
    defer {
      if currentPiece >= 0 { m.releasePiece(currentPiece) }
      unregister(sock)
      sock.close()
    }
    let numPieces = m.metainfo.numPieces
    do {
      sock.setTimeout(ms: 25000)
      sock.write(PeerWire.handshake(infoHash: infoHash, peerId: peerId, extensionProtocol: false))
      try sock.flush()
      guard try readHandshake(sock, infoHash: infoHash) != nil else { return }

      sock.write(PeerWire.interested())
      try sock.flush()

      var peerHas = [Bool](repeating: false, count: numPieces)
      var choked = true
      var pieceBuf: [UInt8] = []
      var pieceLen = 0
      var nextOffset = 0
      var receivedBytes = 0
      var inflight = 0

      while !isStopped && !m.isComplete {
        if !choked && currentPiece < 0, let claimed = m.claimNextPiece(peerHas: peerHas) {
          currentPiece = claimed
          pieceLen = m.metainfo.pieceSize(claimed)
          pieceBuf = [UInt8](repeating: 0, count: pieceLen)
          nextOffset = 0
          receivedBytes = 0
          inflight = 0
        }
        while !choked && currentPiece >= 0 && inflight < PeerWire.maxInflight
          && nextOffset < pieceLen
        {
          let reqLen = min(PeerWire.blockSize, pieceLen - nextOffset)
          sock.write(PeerWire.request(piece: currentPiece, begin: nextOffset, length: reqLen))
          nextOffset += reqLen
          inflight += 1
        }
        try sock.flush()

        let msgLen = Int(try sock.readUInt32())
        if msgLen == 0 { continue }
        if msgLen > 4 * 1024 * 1024 { break }
        let msgId = try sock.readByte()
        switch msgId {
        case 0:  // choke
          try sock.skip(msgLen - 1)
          choked = true
          if currentPiece >= 0 {
            m.releasePiece(currentPiece)
            currentPiece = -1
          }
        case 1:  // unchoke
          try sock.skip(msgLen - 1)
          choked = false
        case 4:  // have
          guard msgLen >= 5 else { return }
          let idx = Int(try sock.readUInt32())
          try sock.skip(msgLen - 5)
          if idx >= 0 && idx < numPieces { peerHas[idx] = true }
        case 5:  // bitfield
          let bf = try sock.readFully(msgLen - 1)
          PeerWire.applyBitfield(bf, to: &peerHas)
        case 7:  // piece
          guard msgLen >= 9 else { return }
          let idx = Int(try sock.readUInt32())
          let begin = Int(try sock.readUInt32())
          let blockLen = msgLen - 9
          if idx == currentPiece && !pieceBuf.isEmpty && begin >= 0
            && begin + blockLen <= pieceBuf.count
          {
            try sock.readFully(into: &pieceBuf, offset: begin, count: blockLen)
            receivedBytes += blockLen
            if inflight > 0 { inflight -= 1 }
            if receivedBytes >= pieceLen {
              if let added = try m.verifyAndWritePiece(currentPiece, data: pieceBuf) {
                addDownloaded(added, window: true)
                currentPiece = -1
                pieceBuf = []
              } else {
                m.releasePiece(currentPiece)
                currentPiece = -1
                return
              }
            }
          } else {
            try sock.skip(blockLen)
          }
        default:
          try sock.skip(msgLen - 1)
        }
      }
    } catch {}
  }

  private func announceAllTrackers(left: Int64) -> [PeerAddress] {
    let list = withLock { _trackers }
    guard let hash = infoHash else { return [] }
    let dl = downloaded
    let found = LockedBox<[PeerAddress]>([])
    let group = DispatchGroup()
    for tr in list {
      group.enter()
      let t = Thread { [self] in
        defer { group.leave() }
        var peers: [PeerAddress] = []
        if tr.hasPrefix("http://") || tr.hasPrefix("https://") {
          peers = (try? self.announceHTTP(tr, infoHash: hash, downloaded: dl, left: left)) ?? []
        } else if tr.hasPrefix("udp://") {
          peers = (try? self.announceUDP(tr, infoHash: hash, downloaded: dl, left: left)) ?? []
        }
        if !peers.isEmpty {
          found.mutate { acc in
            for p in peers where !acc.contains(p) { acc.append(p) }
          }
        }
      }
      t.name = "kotori.torrent.tracker"
      t.start()
    }
    // UDP trackers may need two 4 s round trips; don't wait past that.
    _ = group.wait(timeout: .now() + .seconds(9))
    return found.value
  }

  private func announceHTTP(_ tracker: String, infoHash: [UInt8], downloaded: Int64, left: Int64)
    throws
    -> [PeerAddress]
  {
    let url = TrackerProtocol.httpAnnounceURL(
      tracker: tracker, infoHash: infoHash, peerId: peerId, downloaded: downloaded, left: left)
    let resp = try TorrentHTTP.get(url, timeoutMs: 6000, isCancelled: { [self] in isStopped })
    return try TrackerProtocol.parseHTTPAnnounceResponse(resp)
  }

  private func announceUDP(_ tracker: String, infoHash: [UInt8], downloaded: Int64, left: Int64)
    throws
    -> [PeerAddress]
  {
    guard let comps = URLComponents(string: tracker), let host = comps.host, let port = comps.port,
      port > 0, port <= 65535
    else { return [] }
    let sock = try UDPSocket(host: host, port: UInt16(port), timeoutMs: 4000)
    let tid = UInt32.random(in: .min ... .max)
    try sock.send(TrackerProtocol.udpConnectRequest(transactionId: tid))
    guard
      let connId = TrackerProtocol.parseUDPConnectResponse(
        try sock.receive(maxLength: 16), transactionId: tid)
    else { return [] }
    let annTid = UInt32.random(in: .min ... .max)
    try sock.send(
      TrackerProtocol.udpAnnounceRequest(
        connectionId: connId, transactionId: annTid, infoHash: infoHash, peerId: peerId,
        downloaded: downloaded, left: left, key: UInt32.random(in: .min ... .max)))
    let resp = try sock.receive(maxLength: 2048)
    return TrackerProtocol.parseUDPAnnounceResponse(resp, transactionId: annTid) ?? []
  }
}
