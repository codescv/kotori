import Foundation
import SQLite3

/// Errors raised by the thin SQLite3 wrapper.
public struct SQLiteError: Error, CustomStringConvertible {
  public let code: Int32
  public let message: String
  public var description: String { "SQLite error \(code): \(message)" }
}

nonisolated(unsafe) private let sqliteTransient = unsafeBitCast(
  -1, to: sqlite3_destructor_type.self)

/// Minimal, dependency-free wrapper over the system `libsqlite3`.
public final class SQLiteDatabase: @unchecked Sendable {
  private var handle: OpaquePointer?
  private let lock = NSRecursiveLock()
  public let path: String

  /// Opens (or creates) the database at `path`; pass `":memory:"` for an in-memory database.
  public init(path: String) throws {
    self.path = path
    var db: OpaquePointer?
    let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX
    let rc = sqlite3_open_v2(path, &db, flags, nil)
    guard rc == SQLITE_OK, let db = db else {
      let msg = db.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "open failed"
      sqlite3_close(db)
      throw SQLiteError(code: rc, message: msg)
    }
    handle = db
    if path != ":memory:" {
      try? execute("PRAGMA journal_mode=WAL")
    }
    try execute("PRAGMA foreign_keys=ON")
  }

  deinit {
    sqlite3_close_v2(handle)
  }

  private func error(_ rc: Int32) -> SQLiteError {
    return SQLiteError(code: rc, message: String(cString: sqlite3_errmsg(handle)))
  }

  /// Executes one or more SQL statements without bindings.
  public func execute(_ sql: String) throws {
    lock.lock()
    defer { lock.unlock() }
    var errmsg: UnsafeMutablePointer<CChar>?
    let rc = sqlite3_exec(handle, sql, nil, nil, &errmsg)
    if rc != SQLITE_OK {
      let msg = errmsg.map { String(cString: $0) } ?? "exec failed"
      sqlite3_free(errmsg)
      throw SQLiteError(code: rc, message: msg)
    }
  }

  /// Runs `body` inside a transaction (rolled back if it throws).
  public func transaction<T>(_ body: () throws -> T) throws -> T {
    lock.lock()
    defer { lock.unlock() }
    try execute("BEGIN IMMEDIATE")
    do {
      let result = try body()
      try execute("COMMIT")
      return result
    } catch {
      try? execute("ROLLBACK")
      throw error
    }
  }

  /// Executes a statement with bindings, returning the number of changed rows.
  @discardableResult
  public func run(_ sql: String, _ bindings: [SQLiteValue] = []) throws -> Int {
    lock.lock()
    defer { lock.unlock() }
    let stmt = try prepare(sql)
    defer { sqlite3_finalize(stmt) }
    try bind(stmt, bindings)
    let rc = sqlite3_step(stmt)
    guard rc == SQLITE_DONE || rc == SQLITE_ROW else { throw error(rc) }
    return Int(sqlite3_changes(handle))
  }

  /// Runs a query and maps each row.
  public func query<T>(_ sql: String, _ bindings: [SQLiteValue] = [], map: (SQLiteRow) throws -> T)
    throws -> [T]
  {
    lock.lock()
    defer { lock.unlock() }
    let stmt = try prepare(sql)
    defer { sqlite3_finalize(stmt) }
    try bind(stmt, bindings)
    var out: [T] = []
    while true {
      let rc = sqlite3_step(stmt)
      if rc == SQLITE_DONE { break }
      guard rc == SQLITE_ROW else { throw error(rc) }
      out.append(try map(SQLiteRow(stmt: stmt)))
    }
    return out
  }

  /// A reusable prepared statement for bulk inserts.
  public func withStatement(_ sql: String, _ body: (SQLiteStatement) throws -> Void) throws {
    lock.lock()
    defer { lock.unlock() }
    let stmt = try prepare(sql)
    defer { sqlite3_finalize(stmt) }
    try body(SQLiteStatement(db: self, stmt: stmt))
  }

  public var lastInsertRowID: Int64 {
    return sqlite3_last_insert_rowid(handle)
  }

  fileprivate func prepare(_ sql: String) throws -> OpaquePointer? {
    var stmt: OpaquePointer?
    let rc = sqlite3_prepare_v2(handle, sql, -1, &stmt, nil)
    guard rc == SQLITE_OK else { throw error(rc) }
    return stmt
  }

  fileprivate func bind(_ stmt: OpaquePointer?, _ values: [SQLiteValue]) throws {
    for (i, v) in values.enumerated() {
      let idx = Int32(i + 1)
      let rc: Int32
      switch v {
      case .null: rc = sqlite3_bind_null(stmt, idx)
      case .int(let x): rc = sqlite3_bind_int64(stmt, idx, x)
      case .double(let x): rc = sqlite3_bind_double(stmt, idx, x)
      case .text(let s): rc = sqlite3_bind_text(stmt, idx, s, -1, sqliteTransient)
      case .blob(let d):
        rc = d.withUnsafeBytes { buf in
          sqlite3_bind_blob(stmt, idx, buf.baseAddress, Int32(buf.count), sqliteTransient)
        }
      }
      guard rc == SQLITE_OK else { throw error(rc) }
    }
  }

  fileprivate func step(_ stmt: OpaquePointer?) throws {
    let rc = sqlite3_step(stmt)
    guard rc == SQLITE_DONE || rc == SQLITE_ROW else { throw error(rc) }
  }

  /// Names of the tables in the database.
  public func tableNames() throws -> [String] {
    return try query("SELECT name FROM sqlite_master WHERE type='table'") { $0.string(0) ?? "" }
  }
}

/// A bindable SQLite value.
public enum SQLiteValue {
  case null
  case int(Int64)
  case double(Double)
  case text(String)
  case blob(Data)

  public static func of(_ s: String?) -> SQLiteValue { s.map { .text($0) } ?? .null }
  public static func of(_ i: Int?) -> SQLiteValue { i.map { .int(Int64($0)) } ?? .null }
  public static func of(_ d: Double?) -> SQLiteValue { d.map { .double($0) } ?? .null }
}

/// A row cursor valid only inside `query`'s map closure.
public struct SQLiteRow {
  fileprivate let stmt: OpaquePointer?

  public func isNull(_ i: Int32) -> Bool { sqlite3_column_type(stmt, i) == SQLITE_NULL }
  public func int(_ i: Int32) -> Int64 { sqlite3_column_int64(stmt, i) }
  public func double(_ i: Int32) -> Double { sqlite3_column_double(stmt, i) }
  public func string(_ i: Int32) -> String? {
    guard let c = sqlite3_column_text(stmt, i) else { return nil }
    return String(cString: c)
  }
  public func blob(_ i: Int32) -> Data? {
    guard let p = sqlite3_column_blob(stmt, i) else { return nil }
    return Data(bytes: p, count: Int(sqlite3_column_bytes(stmt, i)))
  }
}

/// A prepared statement that can be re-executed with new bindings.
public struct SQLiteStatement {
  fileprivate let db: SQLiteDatabase
  fileprivate let stmt: OpaquePointer?

  public func run(_ values: [SQLiteValue]) throws {
    sqlite3_reset(stmt)
    sqlite3_clear_bindings(stmt)
    try db.bind(stmt, values)
    try db.step(stmt)
  }
}
