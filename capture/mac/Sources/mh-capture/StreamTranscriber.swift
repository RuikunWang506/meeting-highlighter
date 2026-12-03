// Transcribes one audio stream (system audio or mic) with SpeechAnalyzer +
// SpeechTranscriber, on this Mac, and prints transcript lines.
//
// Apple's docs: the analyzer does no audio conversion (we convert to its
// "best available" format), and one analyzer handles one input sequence, so
// each stream gets its own.
import AVFAudio
import CaptureCore
import CoreMedia
import Foundation
import Speech

final class StreamTranscriber {
  let stream: CaptureCore.Stream
  private let transcriber: SpeechTranscriber
  private let analyzer: SpeechAnalyzer
  private let converter: AudioConverter
  private var timeline: InputTimeline
  private var assembler: SegmentAssembler
  private let writer: EventWriter
  private let inputs: AsyncStream<AnalyzerInput>
  private let inputContinuation: AsyncStream<AnalyzerInput>.Continuation
  private var resultsTask: Task<Void, Never>?

  /// Options used for live transcription:
  /// - volatileResults: partial results while someone is still talking;
  /// - fastResults: "reduces result latency by using a smaller context window"
  ///   (slightly less accurate; the same as Apple's progressiveTranscription preset).
  static func makeTranscriber(locale: Locale) -> SpeechTranscriber {
    SpeechTranscriber(
      locale: locale,
      transcriptionOptions: [],
      reportingOptions: [.volatileResults, .fastResults],
      // Per-word time ranges, used to measure latency from the last word spoken.
      attributeOptions: [.audioTimeRange]
    )
  }

  init(stream: CaptureCore.Stream, locale: Locale, writer: EventWriter) async throws {
    self.stream = stream
    self.writer = writer
    transcriber = Self.makeTranscriber(locale: locale)
    guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
      throw CaptureError.failed(code: "model_unavailable", message: "No audio format available; is the speech model installed?")
    }
    converter = AudioConverter(outputFormat: format)
    timeline = InputTimeline(sampleRate: format.sampleRate)
    assembler = SegmentAssembler(stream: stream)
    // processLifetime keeps the model loaded until we exit; .userInitiated asks
    // the system to treat this as work the user is waiting for.
    analyzer = SpeechAnalyzer(
      modules: [transcriber],
      options: SpeechAnalyzer.Options(priority: .userInitiated, modelRetention: .processLifetime)
    )
    (inputs, inputContinuation) = AsyncStream<AnalyzerInput>.makeStream()
    // Load the model now, so the first words aren't slow ("prepareToAnalyze").
    try await analyzer.prepareToAnalyze(in: format)
  }

  func start() async throws {
    resultsTask = Task { [weak self] in
      guard let self else { return }
      do {
        for try await result in transcriber.results {
          handle(result)
        }
      } catch {
        writer.send(.error(code: "transcription_failed", message: "\(stream.rawValue): \(error.localizedDescription)", permission: nil, fix: nil))
      }
    }
    try await analyzer.start(inputSequence: inputs)
  }

  /// Hand over captured audio. `capturedAtSec` is when it started, in seconds
  /// since capture began. Called on the capture's own queue, one buffer at a time.
  func feed(_ buffer: AVAudioPCMBuffer, capturedAtSec: Double) {
    do {
      let converted = try converter.convert(buffer)
      guard converted.frameLength > 0 else { return }
      let start = timeline.startTime(capturedAtSec: capturedAtSec, frames: Int(converted.frameLength))
      // nil means "continues right after the previous buffer".
      let startTime = start.map { CMTime(value: CMTimeValue(($0 * converted.format.sampleRate).rounded()), timescale: CMTimeScale(converted.format.sampleRate)) }
      inputContinuation.yield(AnalyzerInput(buffer: converted, bufferStartTime: startTime))
    } catch {
      log("\(stream.rawValue): audio conversion failed: \(error)")
    }
  }

  /// Stop: transcribe what's left, print final lines, and finish.
  func finish() async {
    inputContinuation.finish()
    do {
      try await analyzer.finalizeAndFinishThroughEndOfInput()
    } catch {
      log("\(stream.rawValue): finishing failed: \(error)")
    }
    await resultsTask?.value
    for piece in assembler.flush() { print(piece) }
  }

  private func handle(_ result: SpeechTranscriber.Result) {
    let start = result.range.start.seconds
    let end = CMTimeRangeGetEnd(result.range).seconds
    let finalized = result.resultsFinalizationTime.isNumeric ? result.resultsFinalizationTime.seconds : 0
    // Each run (piece) of the text carries the audio time range it came from.
    let text = result.text
    let runs = text.runs.map { run -> (text: String, endSec: Double?) in
      let end = run[AttributeScopes.SpeechAttributes.TimeRangeAttribute.self].map { CMTimeRangeGetEnd($0).seconds }
      return (String(text[run.range].characters), end.flatMap { $0.isFinite ? $0 : nil })
    }
    let pieces = assembler.receive(
      text: String(result.text.characters),
      startSec: start.isFinite ? start : 0,
      endSec: end.isFinite ? end : 0,
      wordEndsSec: wordEndTimes(runs: runs),
      isFinal: result.isFinal,
      finalizedThroughSec: finalized
    )
    for piece in pieces { print(piece) }
  }

  private func print(_ piece: TranscriptPiece) {
    writer.send(.line(
      stream: stream, key: piece.key, text: piece.text,
      startSec: piece.startSec, endSec: piece.endSec, wordEndsSec: piece.wordEndsSec, isFinal: piece.isFinal,
      emittedAtMs: Int64(Date().timeIntervalSince1970 * 1000)
    ))
  }
}

/// Makes sure the speech model for the locale is on this Mac, downloading it
/// if needed. Returns the locale the transcriber will actually use.
func prepareSpeechModel(localeIdentifier: String, writer: EventWriter) async throws -> Locale {
  guard SpeechTranscriber.isAvailable else {
    throw CaptureError.failed(code: "transcriber_unavailable", message: "On-device transcription (SpeechTranscriber) isn't available on this Mac.")
  }
  // May return a near-equivalent, e.g. en_GB for en-IE.
  guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: localeIdentifier)) else {
    throw CaptureError.failed(code: "locale_unsupported", message: "Locale \(localeIdentifier) isn't supported by on-device transcription.")
  }
  let probe = StreamTranscriber.makeTranscriber(locale: locale)
  // The request is nil when nothing needs installing. Only announce a real download.
  if let request = try await AssetInventory.assetInstallationRequest(supporting: [probe]) {
    if await AssetInventory.status(forModules: [probe]) != .installed {
      writer.send(.status(state: "installing_model", message: "Downloading the speech model for \(locale.identifier) (first run only)"))
    }
    try await request.downloadAndInstall()
  }
  return locale
}
