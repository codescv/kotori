import Compression
import Foundation

/// Errors raised while reading ZIP / CBZ / EPUB archives.
public enum ZipError: Error, Equatable {
  case notAZip
  case corrupt(String)
  case unsupportedCompression(UInt16)
  case entryNotFound(String)
  case decompressionFailed(String)
}

/// CRC-32 (IEEE 802.3), as used by ZIP.
public enum CRC32 {
  private static let table: [UInt32] = (0..<256).map { i -> UInt32 in
    var c = UInt32(i)
    for _ in 0..<8 { c = (c & 1) != 0 ? 0xEDB8_8320 ^ (c >> 1) : c >> 1 }
    return c
  }

  public static func checksum(_ data: Data) -> UInt32 {
    var crc: UInt32 = 0xFFFF_FFFF
    data.withUnsafeBytes { (buf: UnsafeRawBufferPointer) in
      for b in buf { crc = table[Int((crc ^ UInt32(b)) & 0xFF)] ^ (crc >> 8) }
    }
    return crc ^ 0xFFFF_FFFF
  }
}

/// One entry of a ZIP central directory.
public struct ZipEntry: Hashable, Sendable {
  public let path: String
  public let compressionMethod: UInt16
  public let compressedSize: UInt64
  public let uncompressedSize: UInt64
  public let localHeaderOffset: UInt64
  public let crc32: UInt32

  public var isDirectory: Bool { path.hasSuffix("/") }
  public var fileName: String { (path as NSString).lastPathComponent }
}

/// A read-only ZIP archive reader (stored + DEFLATE, ZIP64 aware) built on Apple's
/// `Compression` framework, used for CBZ manga, EPUB books and Yomitan dictionaries.
public final class ZipArchive: @unchecked Sendable {
  public let data: Data
  public let entries: [ZipEntry]
  private let byPath: [String: ZipEntry]

  public convenience init(url: URL) throws {
    try self.init(data: Data(contentsOf: url, options: .alwaysMapped))
  }

  public init(data: Data) throws {
    self.data = data
    self.entries = try ZipArchive.readCentralDirectory(data)
    var map: [String: ZipEntry] = [:]
    for e in entries { map[e.path] = e }
    byPath = map
  }

  public func entry(_ path: String) -> ZipEntry? { byPath[path] }

  /// Reads and decompresses the entry at `path`.
  public func read(_ path: String) throws -> Data {
    guard let e = byPath[path] else { throw ZipError.entryNotFound(path) }
    return try read(e)
  }

  /// Largest single entry Kotori will decompress (guards against zip bombs / corrupt sizes).
  public static let maxEntrySize = 256 * 1024 * 1024

  /// Reads and decompresses `entry`, verifying its CRC. Malformed offsets/sizes throw
  /// `ZipError.corrupt` instead of trapping.
  public func read(_ entry: ZipEntry) throws -> Data {
    guard let base = Int(exactly: entry.localHeaderOffset), base <= data.count - 30,
      data.count >= 30,
      u32(data, base) == 0x0403_4B50
    else {
      throw ZipError.corrupt("bad local header for \(entry.path)")
    }
    let nameLen = Int(u16(data, base + 26))
    let extraLen = Int(u16(data, base + 28))
    let start = base + 30 + nameLen + extraLen  // bounded: base <= count - 30, lens <= 0xFFFF
    guard let csize = Int(exactly: entry.compressedSize), csize <= data.count,
      start <= data.count - csize
    else {
      throw ZipError.corrupt("entry \(entry.path) exceeds archive")
    }
    let end = start + csize
    guard let usize = Int(exactly: entry.uncompressedSize), usize <= ZipArchive.maxEntrySize else {
      throw ZipError.corrupt("entry \(entry.path) is too large (\(entry.uncompressedSize) bytes)")
    }
    let raw = data.subdata(in: (data.startIndex + start)..<(data.startIndex + end))
    let out: Data
    switch entry.compressionMethod {
    case 0:
      guard raw.count == usize else {
        throw ZipError.corrupt("stored size mismatch for \(entry.path)")
      }
      out = raw
    case 8:
      out = try ZipArchive.inflate(raw, expectedSize: usize)
    default:
      throw ZipError.unsupportedCompression(entry.compressionMethod)
    }
    if entry.crc32 != 0 && CRC32.checksum(out) != entry.crc32 {
      throw ZipError.corrupt("CRC mismatch for \(entry.path)")
    }
    return out
  }

  /// Raw DEFLATE (RFC 1951) decompression using `COMPRESSION_ZLIB`.
  public static func inflate(_ raw: Data, expectedSize: Int) throws -> Data {
    if expectedSize == 0 { return Data() }
    guard expectedSize > 0, expectedSize <= maxEntrySize else {
      throw ZipError.decompressionFailed("refusing to inflate \(expectedSize) bytes")
    }
    // DEFLATE cannot expand data by more than ~1032:1; reject impossible size claims up front.
    guard raw.count > 0, expectedSize / 1032 <= raw.count else {
      throw ZipError.decompressionFailed(
        "declared size \(expectedSize) impossible for \(raw.count) input bytes")
    }
    var out = Data(count: expectedSize)
    let written = out.withUnsafeMutableBytes { (dst: UnsafeMutableRawBufferPointer) -> Int in
      raw.withUnsafeBytes { (src: UnsafeRawBufferPointer) -> Int in
        guard let d = dst.bindMemory(to: UInt8.self).baseAddress,
          let s = src.bindMemory(to: UInt8.self).baseAddress
        else { return 0 }
        return compression_decode_buffer(d, expectedSize, s, raw.count, nil, COMPRESSION_ZLIB)
      }
    }
    guard written == expectedSize else {
      throw ZipError.decompressionFailed("inflated \(written) of \(expectedSize) bytes")
    }
    return out
  }

  /// Raw DEFLATE compression using `COMPRESSION_ZLIB`.
  public static func deflate(_ input: Data) -> Data? {
    if input.isEmpty { return Data() }
    let capacity = input.count + input.count / 2 + 1024
    var out = Data(count: capacity)
    let written = out.withUnsafeMutableBytes { (dst: UnsafeMutableRawBufferPointer) -> Int in
      input.withUnsafeBytes { (src: UnsafeRawBufferPointer) -> Int in
        guard let d = dst.bindMemory(to: UInt8.self).baseAddress,
          let s = src.bindMemory(to: UInt8.self).baseAddress
        else { return 0 }
        return compression_encode_buffer(d, capacity, s, input.count, nil, COMPRESSION_ZLIB)
      }
    }
    guard written > 0 else { return nil }
    return out.prefix(written)
  }

  private static func readCentralDirectory(_ data: Data) throws -> [ZipEntry] {
    guard data.count >= 22 else { throw ZipError.notAZip }
    // Locate the End Of Central Directory record (max 64 KiB comment).
    var eocd = -1
    let minPos = max(0, data.count - 22 - 0xFFFF)
    var p = data.count - 22
    while p >= minPos {
      if u32(data, p) == 0x0605_4B50 {
        eocd = p
        break
      }
      p -= 1
    }
    guard eocd >= 0 else { throw ZipError.notAZip }
    var count = UInt64(u16(data, eocd + 10))
    var cdSize = UInt64(u32(data, eocd + 12))
    var cdOffset = UInt64(u32(data, eocd + 16))
    if count == 0xFFFF || cdSize == 0xFFFF_FFFF || cdOffset == 0xFFFF_FFFF {
      // ZIP64 end of central directory locator sits right before the EOCD.
      let loc = eocd - 20
      guard loc >= 0, u32(data, loc) == 0x0706_4B50 else {
        throw ZipError.corrupt("missing ZIP64 locator")
      }
      guard let z64 = Int(exactly: u64(data, loc + 8)), z64 <= data.count - 56, data.count >= 56,
        u32(data, z64) == 0x0606_4B50
      else {
        throw ZipError.corrupt("bad ZIP64 EOCD")
      }
      count = u64(data, z64 + 32)
      cdSize = u64(data, z64 + 40)
      cdOffset = u64(data, z64 + 48)
    }
    let (cdEnd, overflow) = cdOffset.addingReportingOverflow(cdSize)
    guard !overflow, cdEnd <= UInt64(data.count) else {
      throw ZipError.corrupt("central directory out of range")
    }
    // Every central directory record is at least 46 bytes.
    guard count <= UInt64(data.count / 46) else {
      throw ZipError.corrupt("implausible entry count \(count)")
    }
    var entries: [ZipEntry] = []
    entries.reserveCapacity(Int(count))
    var pos = Int(cdOffset)
    for _ in 0..<count {
      guard pos <= data.count - 46, u32(data, pos) == 0x0201_4B50 else {
        throw ZipError.corrupt("bad central directory entry")
      }
      let flags = u16(data, pos + 8)
      let method = u16(data, pos + 10)
      let crc = u32(data, pos + 16)
      var csize = UInt64(u32(data, pos + 20))
      var usize = UInt64(u32(data, pos + 24))
      let nameLen = Int(u16(data, pos + 28))
      let extraLen = Int(u16(data, pos + 30))
      let commentLen = Int(u16(data, pos + 32))
      var offset = UInt64(u32(data, pos + 42))
      let nameStart = pos + 46
      guard nameStart + nameLen + extraLen + commentLen <= data.count else {
        throw ZipError.corrupt("truncated central directory")
      }
      let nameData = data.subdata(
        in: (data.startIndex + nameStart)..<(data.startIndex + nameStart + nameLen))
      let utf8 = (flags & 0x0800) != 0
      let name =
        String(data: nameData, encoding: .utf8)
        ?? (utf8 ? nil : String(data: nameData, encoding: .shiftJIS))
        ?? String(decoding: nameData, as: UTF8.self)
      // ZIP64 extended information extra field.
      var ep = nameStart + nameLen
      let extraEnd = ep + extraLen
      while ep + 4 <= extraEnd {
        let tag = u16(data, ep)
        let size = Int(u16(data, ep + 2))
        var fp = ep + 4
        if tag == 0x0001 {
          if usize == 0xFFFF_FFFF, fp + 8 <= extraEnd {
            usize = u64(data, fp)
            fp += 8
          }
          if csize == 0xFFFF_FFFF, fp + 8 <= extraEnd {
            csize = u64(data, fp)
            fp += 8
          }
          if offset == 0xFFFF_FFFF, fp + 8 <= extraEnd {
            offset = u64(data, fp)
          }
        }
        ep += 4 + size
      }
      entries.append(
        ZipEntry(
          path: name.replacingOccurrences(of: "\\", with: "/"), compressionMethod: method,
          compressedSize: csize, uncompressedSize: usize, localHeaderOffset: offset, crc32: crc))
      pos = nameStart + nameLen + extraLen + commentLen
    }
    return entries
  }
}

@inline(__always) func u16(_ d: Data, _ i: Int) -> UInt16 {
  let s = d.startIndex + i
  return UInt16(d[s]) | (UInt16(d[s + 1]) << 8)
}

@inline(__always) func u32(_ d: Data, _ i: Int) -> UInt32 {
  let s = d.startIndex + i
  return UInt32(d[s]) | (UInt32(d[s + 1]) << 8) | (UInt32(d[s + 2]) << 16)
    | (UInt32(d[s + 3]) << 24)
}

@inline(__always) func u64(_ d: Data, _ i: Int) -> UInt64 {
  return UInt64(u32(d, i)) | (UInt64(u32(d, i + 4)) << 32)
}

/// A minimal ZIP writer (stored or DEFLATE entries) used for Anki/backup export and tests.
public struct ZipWriter {
  private var body = Data()
  private var central = Data()
  private var count: UInt16 = 0

  public init() {}

  public mutating func add(path: String, data: Data, compress: Bool = true) {
    let name = Data(path.utf8)
    let crc = CRC32.checksum(data)
    var method: UInt16 = 0
    var payload = data
    if compress, let deflated = ZipArchive.deflate(data), deflated.count < data.count {
      method = 8
      payload = deflated
    }
    let offset = UInt32(body.count)
    var local = Data()
    local.appendLE32(0x0403_4B50)
    local.appendLE16(20)
    local.appendLE16(0x0800)
    local.appendLE16(method)
    local.appendLE16(0)
    local.appendLE16(0x21)
    local.appendLE32(crc)
    local.appendLE32(UInt32(payload.count))
    local.appendLE32(UInt32(data.count))
    local.appendLE16(UInt16(name.count))
    local.appendLE16(0)
    local.append(name)
    body.append(local)
    body.append(payload)

    var c = Data()
    c.appendLE32(0x0201_4B50)
    c.appendLE16(20)
    c.appendLE16(20)
    c.appendLE16(0x0800)
    c.appendLE16(method)
    c.appendLE16(0)
    c.appendLE16(0x21)
    c.appendLE32(crc)
    c.appendLE32(UInt32(payload.count))
    c.appendLE32(UInt32(data.count))
    c.appendLE16(UInt16(name.count))
    c.appendLE16(0)
    c.appendLE16(0)
    c.appendLE16(0)
    c.appendLE16(0)
    c.appendLE32(0)
    c.appendLE32(offset)
    c.append(name)
    central.append(c)
    count += 1
  }

  public func finish() -> Data {
    var out = body
    let cdOffset = UInt32(out.count)
    out.append(central)
    out.appendLE32(0x0605_4B50)
    out.appendLE16(0)
    out.appendLE16(0)
    out.appendLE16(count)
    out.appendLE16(count)
    out.appendLE32(UInt32(central.count))
    out.appendLE32(cdOffset)
    out.appendLE16(0)
    return out
  }
}

extension Data {
  mutating func appendLE16(_ v: UInt16) {
    append(UInt8(v & 0xFF))
    append(UInt8(v >> 8))
  }

  mutating func appendLE32(_ v: UInt32) {
    for shift in stride(from: 0, to: 32, by: 8) { append(UInt8((v >> UInt32(shift)) & 0xFF)) }
  }
}
