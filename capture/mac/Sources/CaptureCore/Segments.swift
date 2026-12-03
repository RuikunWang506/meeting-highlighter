// Turns SpeechTranscriber results into transcript lines with stable keys.
//
// SpeechTranscriber sends "volatile" (partial) results for a stretch of audio,
// each replacing the previous ones, and usually a final result at the end.
// But Apple's docs say a final result is NOT guaranteed: if finalizing didn't
// change a volatile result, the module may never send it again. Every result
// carries `resultsFinalizationTime`: audio before it is final and won't get new
// results. So a partial line whose audio ends before that time is promoted to a
// final line here. Without this, some lines would never be stored.

/// One line to print: a partial line, or the final version of a line.
public struct TranscriptPiece: Equatable, Sendable {
  public let key: String
  public let text: String
  public let startSec: Double
  public let endSec: Double
  /// When each word (split on spaces) ended. Only for final results with word times.
  public let wordEndsSec: [Double]?
  public let isFinal: Bool
}

public struct SegmentAssembler: Sendable {
  public let stream: Stream
  private var nextNumber = 1
  /// Partial lines shown but not final yet, in time order.
  private var pending: [TranscriptPiece] = []

  public init(stream: Stream) {
    self.stream = stream
  }

  /// Handle one result. Returns the lines to print (zero, one or more).
  /// `finalizedThroughSec` is the result's resultsFinalizationTime.
  /// `wordEndsSec`: when each word ended, if the transcriber gave word times.
  public mutating func receive(
    text rawText: String, startSec: Double, endSec: Double, wordEndsSec: [Double]? = nil,
    isFinal: Bool, finalizedThroughSec: Double
  ) -> [TranscriptPiece] {
    let text = cleanText(rawText)
    var output: [TranscriptPiece] = []

    // Partial lines for the same stretch of audio are replaced by this result.
    let overlapping = pending.filter { Self.overlaps($0, startSec, endSec) }
    pending.removeAll { Self.overlaps($0, startSec, endSec) }

    var currentKey: String?
    if !text.isEmpty {
      // Keep the key of the partial line this result replaces, so the panel
      // updates that line instead of adding a new one.
      let key = overlapping.first?.key ?? newKey()
      let piece = TranscriptPiece(
        key: key, text: text, startSec: startSec, endSec: endSec,
        wordEndsSec: isFinal ? wordEndsSec : nil, isFinal: isFinal)
      output.append(piece)
      if !isFinal {
        pending.append(piece)
        pending.sort { $0.startSec < $1.startSec }
        currentKey = key
      }
    }

    // Promote partial lines whose audio is now final (see the note at the top).
    let finished = pending.filter { $0.endSec <= finalizedThroughSec && $0.key != currentKey }
    pending.removeAll { $0.endSec <= finalizedThroughSec && $0.key != currentKey }
    output += finished.map { $0.asFinal() }
    return output
  }

  /// When capture stops: every remaining partial line becomes final.
  public mutating func flush() -> [TranscriptPiece] {
    defer { pending.removeAll() }
    return pending.map { $0.asFinal() }
  }

  private mutating func newKey() -> String {
    defer { nextNumber += 1 }
    return "\(stream.rawValue)-\(nextNumber)"
  }

  private static func overlaps(_ piece: TranscriptPiece, _ start: Double, _ end: Double) -> Bool {
    // A zero-length result overlaps a line if it falls inside it.
    if end <= start { return start >= piece.startSec && start <= piece.endSec }
    return start < piece.endSec && end > piece.startSec
  }
}

extension TranscriptPiece {
  func asFinal() -> TranscriptPiece {
    TranscriptPiece(key: key, text: text, startSec: startSec, endSec: endSec, wordEndsSec: nil, isFinal: true)
  }
}

/// When each word of `text` ended, given the text's pieces ("runs") and each
/// run's end time (nil when a run has no time). Returns nil unless every word
/// gets a time. Words are split on whitespace, as in `cleanText`.
public func wordEndTimes(runs: [(text: String, endSec: Double?)]) -> [Double]? {
  var ends: [Double] = []
  var pendingWords = 0  // words seen in runs without a time
  for run in runs {
    let words = run.text.split(whereSeparator: \.isWhitespace).count
    guard let end = run.endSec else {
      pendingWords += words
      continue
    }
    // A word without its own time ends no later than the next timed run.
    ends += Array(repeating: end, count: pendingWords + words)
    pendingWords = 0
  }
  return pendingWords == 0 && !ends.isEmpty ? ends : nil
}

/// Plain text from a transcriber result, with spacing cleaned up.
public func cleanText(_ text: String) -> String {
  text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
}

/// Works out the start time to give the speech analyzer for each audio buffer.
///
/// Times are seconds since capture started. Contiguous audio gets `nil`
/// ("continues right after the previous buffer"). After a gap (e.g. system
/// audio may send nothing while nothing plays), the buffer gets its real start
/// time, so transcript times stay true to the clock. The analyzer requires that
/// a buffer never starts before the end of the previous one.
public struct InputTimeline: Sendable {
  public let sampleRate: Double
  /// Gaps smaller than this are treated as jitter, not silence.
  public let gapToleranceSec: Double
  private var nextExpectedSec: Double?

  public init(sampleRate: Double, gapToleranceSec: Double = 0.1) {
    self.sampleRate = sampleRate
    self.gapToleranceSec = gapToleranceSec
  }

  /// `capturedAtSec`: when the buffer's audio started. `frames`: its length after conversion.
  /// Returns the explicit start time to pass, or nil when the buffer just continues.
  public mutating func startTime(capturedAtSec: Double, frames: Int) -> Double? {
    let duration = Double(frames) / sampleRate
    var explicitStart: Double?
    let start: Double
    if let expected = nextExpectedSec, capturedAtSec - expected <= gapToleranceSec {
      start = expected
    } else {
      start = max(capturedAtSec, nextExpectedSec ?? 0)
      explicitStart = start
    }
    nextExpectedSec = start + duration
    return explicitStart
  }
}
