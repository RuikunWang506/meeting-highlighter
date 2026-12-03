import AVFAudio
import Testing

@testable import CaptureCore

@Suite struct OptionsTests {
  @Test func defaultsCaptureBothStreams() throws {
    let options = try Options.parse(["--meeting-id", "m1"])
    #expect(options.meetingId == "m1")
    #expect(options.locale == "en-US")
    #expect(options.streams == [.system, .mic])
  }

  @Test func flagsTurnStreamsOff() throws {
    #expect(try Options.parse(["--meeting-id", "m1", "--no-mic"]).streams == [.system])
    #expect(try Options.parse(["--meeting-id", "m1", "--no-system", "--locale", "en-GB"]).streams == [.mic])
  }

  @Test func audioFilesNeedNoMeetingId() throws {
    let micOnly = try Options.parse(["--mic-file", "a.aiff"])
    #expect(micOnly.usesFiles)
    #expect(micOnly.streams == [.mic])
    let both = try Options.parse(["--system-file", "s.aiff", "--mic-file", "m.aiff"])
    #expect(both.streams == [.system, .mic])
  }

  @Test func rejectsBadArguments() {
    #expect(throws: Options.ParseError(message: "--meeting-id is required")) { try Options.parse([]) }
    #expect(throws: Options.ParseError(message: "--locale needs a value")) {
      try Options.parse(["--meeting-id", "m1", "--locale"])
    }
    #expect(throws: Options.ParseError(message: "Unknown argument: --loud")) {
      try Options.parse(["--meeting-id", "m1", "--loud"])
    }
    #expect(throws: Options.ParseError(message: "--no-mic and --no-system together leave nothing to capture")) {
      try Options.parse(["--meeting-id", "m1", "--no-mic", "--no-system"])
    }
  }
}

@Suite struct EventTests {
  @Test func lineEventIsOneJSONLineWithRoundedTimes() {
    let event = Event.line(
      stream: .system, key: "system-1", text: "Hi / there", startSec: 1.23456, endSec: 2.0001,
      wordEndsSec: nil, isFinal: false, emittedAtMs: 1_700_000_000_123)
    #expect(
      event.jsonLine()
        == #"{"emittedAtMs":1700000000123,"endSec":2,"isFinal":false,"key":"system-1","startSec":1.235,"stream":"system","text":"Hi / there","type":"line"}"#
    )
  }

  @Test func permissionErrorNamesPermissionAndFix() {
    let event = Event.error(code: "permission_denied", message: "m", permission: "microphone", fix: "f")
    #expect(
      event.jsonLine()
        == #"{"code":"permission_denied","fix":"f","message":"m","permission":"microphone","type":"error"}"#)
    // Fields that aren't set are left out.
    #expect(Event.error(code: "c", message: "m", permission: nil, fix: nil).jsonLine() == #"{"code":"c","message":"m","type":"error"}"#)
  }

  @Test func warningCarriesItsFix() {
    let event = Event.warning(code: "no_system_audio", message: "m", fix: "f")
    #expect(event.jsonLine() == #"{"code":"no_system_audio","fix":"f","message":"m","type":"warning"}"#)
  }

  @Test func writerSendsWholeLines() {
    var lines: [String] = []
    let writer = EventWriter { lines.append($0) }
    writer.send(.stopped)
    writer.send(.ready(startedAtMs: 5, streams: [.mic], locale: "en_US"))
    #expect(lines == [#"{"type":"stopped"}"#, #"{"locale":"en_US","startedAtMs":5,"streams":["mic"],"type":"ready"}"#])
  }
}

@Suite struct SegmentAssemblerTests {
  // Shorthand: run one result through the assembler and describe what came out.
  func feed(
    _ assembler: inout SegmentAssembler, _ text: String, _ start: Double, _ end: Double,
    final isFinal: Bool = false, finalizedThrough: Double = 0
  ) -> [String] {
    assembler.receive(text: text, startSec: start, endSec: end, isFinal: isFinal, finalizedThroughSec: finalizedThrough)
      .map { "\($0.key) \($0.isFinal ? "final" : "partial") \($0.text)" }
  }

  @Test func partialsShareTheKeyOfTheirFinal() {
    var a = SegmentAssembler(stream: .mic)
    #expect(feed(&a, "what's", 1, 1.5) == ["mic-1 partial what's"])
    #expect(feed(&a, "what's the rate", 1, 2.2) == ["mic-1 partial what's the rate"])
    #expect(feed(&a, "What's the rate limit?", 1, 2.6, final: true, finalizedThrough: 2.6) == ["mic-1 final What's the rate limit?"])
    #expect(feed(&a, "next", 3, 3.4) == ["mic-2 partial next"])
  }

  @Test func promotesAPartialOnceItsAudioIsFinalized() {
    // The docs: a final result isn't guaranteed when finalizing changed nothing.
    var a = SegmentAssembler(stream: .system)
    #expect(feed(&a, "hello there", 0.5, 1.4) == ["system-1 partial hello there"])
    // A later result says audio up to 2.0 s is final: "hello there" is done.
    #expect(feed(&a, "how are", 2.1, 2.8, finalizedThrough: 2.0) == ["system-2 partial how are", "system-1 final hello there"])
    #expect(a.flush().map(\.key) == ["system-2"])
    #expect(a.flush().isEmpty)
  }

  @Test func finalLinesKeepWordTimesAndPartialsDont() {
    var a = SegmentAssembler(stream: .mic)
    let partial = a.receive(text: "hi there", startSec: 1, endSec: 3, wordEndsSec: [1.5, 2.2], isFinal: false, finalizedThroughSec: 0)
    #expect(partial.map(\.wordEndsSec) == [nil])
    let final = a.receive(text: "hi there", startSec: 1, endSec: 2.3, wordEndsSec: [1.5, 2.2], isFinal: true, finalizedThroughSec: 2.3)
    #expect(final.map(\.wordEndsSec) == [[1.5, 2.2]])
  }

  @Test func wordEndTimesFromRuns() {
    #expect(wordEndTimes(runs: [("So", 0.4), (" for the", 0.9), (" API?", 1.6)]) == [0.4, 0.9, 0.9, 1.6])
    // A word without a time takes the next timed run's end.
    #expect(wordEndTimes(runs: [("um", nil), (" yes", 1.0)]) == [1.0, 1.0])
    #expect(wordEndTimes(runs: [("no", nil)]) == nil)
    #expect(wordEndTimes(runs: []) == nil)
  }

  @Test func emptyResultsAddNoLines() {
    var a = SegmentAssembler(stream: .mic)
    #expect(feed(&a, "  ", 0, 1) == [])
    #expect(feed(&a, "hi", 1, 1.2) == ["mic-1 partial hi"])
  }

  @Test func cleansWhitespace() {
    #expect(cleanText("  hello\n  world  ") == "hello world")
  }
}

@Suite struct InputTimelineTests {
  @Test func contiguousBuffersGetNilAndGapsGetTheirRealTime() {
    var t = InputTimeline(sampleRate: 16_000)
    // First buffer: always an explicit time (capture started 0.3 s earlier).
    #expect(t.startTime(capturedAtSec: 0.3, frames: 1600) == 0.3)  // 0.3 to 0.4
    #expect(t.startTime(capturedAtSec: 0.4, frames: 1600) == nil)  // continues
    #expect(t.startTime(capturedAtSec: 0.45, frames: 1600) == nil)  // jitter, still continues (0.5 to 0.6)
    #expect(t.startTime(capturedAtSec: 5.0, frames: 1600) == 5.0)  // after silence
  }

  @Test func neverStartsBeforeThePreviousBufferEnds() {
    var t = InputTimeline(sampleRate: 16_000, gapToleranceSec: 0)
    _ = t.startTime(capturedAtSec: 1.0, frames: 16_000)  // 1.0 to 2.0
    #expect(t.startTime(capturedAtSec: 1.5, frames: 1600) == nil)
  }
}

@Suite struct AudioConversionTests {
  @Test func converts48kStereoFloatTo16kMonoInt16() throws {
    let input = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
    let output = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!
    let buffer = AVAudioPCMBuffer(pcmFormat: input, frameCapacity: 4800)!
    buffer.frameLength = 4800  // 100 ms
    // A 440 Hz tone, so the converter has real signal.
    for frame in 0..<4800 {
      let sample = Float(sin(2 * Double.pi * 440 * Double(frame) / 48_000)) * 0.5
      buffer.floatChannelData![0][frame] = sample
      buffer.floatChannelData![1][frame] = sample
    }

    let converter = AudioConverter(outputFormat: output)
    var frames = 0
    for _ in 0..<10 {  // one second in 100 ms pieces
      let converted = try converter.convert(buffer)
      #expect(converted.format == output)
      frames += Int(converted.frameLength)
    }
    // About 16,000 frames for one second; the resampler may hold back a few.
    #expect(abs(frames - 16_000) < 200)
  }

  @Test func exactSilenceIsNotSound() {
    let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
    let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 480)!
    buffer.frameLength = 480  // starts as all zeros: what a tap without permission delivers
    #expect(!containsSound(buffer))
    // Even a very quiet sample counts as sound.
    buffer.floatChannelData![0][300] = 0.00001
    #expect(containsSound(buffer))
  }
}
