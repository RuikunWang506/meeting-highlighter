// The events mh-capture prints on stdout, one JSON object per line.
// The server reads them in src/server/sources/mac.ts. Keep both in sync.
import Foundation

/// Which audio stream a line came from.
public enum Stream: String, Codable, Sendable, CaseIterable {
  /// System audio: the other people in the call. Speaker "Others".
  case system
  /// The microphone: you. Speaker "Me".
  case mic
}

public enum Event: Equatable, Sendable {
  /// Something is happening before capture starts (e.g. installing the speech model).
  case status(state: String, message: String)
  /// Capture has started. Every line's times are seconds after `startedAtMs`
  /// (milliseconds since 1970).
  case ready(startedAtMs: Int64, streams: [Stream], locale: String)
  /// A transcript line. A partial line (isFinal false) and the final line it
  /// becomes share the same key. Final lines carry `wordEndsSec`, when each
  /// word (split on spaces) ended, if the transcriber gave word times. Used to
  /// measure latency per word. Partial lines have no word times: their
  /// `endSec` is the end of the audio processed so far, not of the last word.
  case line(
    stream: Stream, key: String, text: String, startSec: Double, endSec: Double, wordEndsSec: [Double]?,
    isFinal: Bool, emittedAtMs: Int64)
  /// A problem. For a missing permission, `permission` names it and `fix` says where to grant it.
  case error(code: String, message: String, permission: String?, fix: String?)
  /// Something may be wrong, but capture goes on (e.g. only silence from system audio,
  /// which can mean the permission is missing). `fix` says what to check.
  case warning(code: String, message: String, fix: String?)
  /// Capture stopped cleanly.
  case stopped

  /// The fields of this event's JSON object. Times are rounded to milliseconds.
  var fields: EventFields {
    var f = EventFields()
    switch self {
    case .status(let state, let message):
      f.type = "status"; f.state = state; f.message = message
    case .ready(let startedAtMs, let streams, let locale):
      f.type = "ready"; f.startedAtMs = startedAtMs; f.streams = streams.map(\.rawValue); f.locale = locale
    case .line(let stream, let key, let text, let startSec, let endSec, let wordEndsSec, let isFinal, let emittedAtMs):
      f.type = "line"; f.stream = stream.rawValue; f.key = key; f.text = text
      f.startSec = roundToMs(startSec); f.endSec = roundToMs(endSec); f.wordEndsSec = wordEndsSec?.map(roundToMs)
      f.isFinal = isFinal; f.emittedAtMs = emittedAtMs
    case .error(let code, let message, let permission, let fix):
      f.type = "error"; f.code = code; f.message = message; f.permission = permission; f.fix = fix
    case .warning(let code, let message, let fix):
      f.type = "warning"; f.code = code; f.message = message; f.fix = fix
    case .stopped:
      f.type = "stopped"
    }
    return f
  }

  /// One line of JSON, without the newline.
  public func jsonLine() -> String {
    // JSONEncoder writes numbers in their shortest form (1.235, not
    // 1.2350000000000001) and leaves out fields that are nil.
    // .sortedKeys keeps the output stable (handy for tests and diffs).
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    let data = try! encoder.encode(fields)
    return String(decoding: data, as: UTF8.self)
  }
}

/// Every field any event can have. Encodable writes only the ones that are set.
struct EventFields: Encodable {
  var type = ""
  var state: String?
  var message: String?
  var startedAtMs: Int64?
  var streams: [String]?
  var locale: String?
  var stream: String?
  var key: String?
  var text: String?
  var startSec: Double?
  var endSec: Double?
  var wordEndsSec: [Double]?
  var isFinal: Bool?
  var emittedAtMs: Int64?
  var code: String?
  var permission: String?
  var fix: String?
}

public func roundToMs(_ seconds: Double) -> Double {
  (seconds * 1000).rounded() / 1000
}

/// Writes events to stdout, one per line, from any thread.
public final class EventWriter: @unchecked Sendable {
  private let lock = NSLock()
  private let write: (String) -> Void

  /// `write` defaults to stdout; tests pass their own.
  public init(write: @escaping (String) -> Void = { line in
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
  }) {
    self.write = write
  }

  public func send(_ event: Event) {
    // The lock stops two threads from mixing their lines together.
    lock.lock()
    defer { lock.unlock() }
    write(event.jsonLine())
  }
}

/// Logs go to stderr, so they never mix with the JSON on stdout.
public func log(_ message: String) {
  FileHandle.standardError.write(Data("mh-capture: \(message)\n".utf8))
}
