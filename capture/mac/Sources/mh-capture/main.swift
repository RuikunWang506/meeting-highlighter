// mh-capture: captures system audio ("Others") and the microphone ("Me"),
// transcribes both on this Mac, and prints JSON events on stdout (see
// CaptureCore/Events.swift and README.md). Logs go to stderr.
//
// Exit codes: 0 stopped normally, 2 bad arguments, 3 missing permission,
// 4 any other failure.
//
// It stops on SIGINT/SIGTERM, or when stdin closes (so it never outlives the
// server that started it).
import AVFAudio
import CaptureCore
import Foundation

let writer = EventWriter()

func fail(_ error: Error) -> Never {
  switch error {
  case CaptureError.permission(let permission, let message, let fix):
    writer.send(.error(code: "permission_denied", message: message, permission: permission, fix: fix))
    exit(3)
  case CaptureError.failed(let code, let message):
    writer.send(.error(code: code, message: message, permission: nil, fix: nil))
    exit(4)
  default:
    writer.send(.error(code: "capture_failed", message: "\(error)", permission: nil, fix: nil))
    exit(4)
  }
}

// MARK: - Stop signals

/// Resolves once, when we should stop: a signal, stdin closing, or a capture error.
let (stopRequests, requestStop) = AsyncStream<String>.makeStream()

for signalNumber in [SIGINT, SIGTERM] {
  signal(signalNumber, SIG_IGN)  // handled below instead of killing the process
  let source = DispatchSource.makeSignalSource(signal: signalNumber, queue: .global())
  source.setEventHandler { requestStop.yield(signalNumber == SIGINT ? "SIGINT" : "SIGTERM") }
  source.resume()
  // Keep the source alive for the life of the process.
  _ = Unmanaged.passRetained(source)
}

func watchStdin() {
  Thread.detachNewThread {
    // read() returns 0 at end of file: the server closed our stdin or exited.
    var byte: UInt8 = 0
    while read(STDIN_FILENO, &byte, 1) > 0 {}
    requestStop.yield("stdin closed")
  }
}

// MARK: - Run

let options: Options
do {
  options = try Options.parse(Array(CommandLine.arguments.dropFirst()))
} catch {
  writer.send(.error(code: "bad_arguments", message: error.message, permission: nil, fix: nil))
  log(Options.usage)
  exit(2)
}

do {
  // Permissions first, so a missing one is reported before anything slow.
  if !options.usesFiles {
    if options.captureSystem { try SystemAudioTap.checkPermission() }
    if options.captureMic { try await MicCapture.checkPermission() }
  }

  writer.send(.status(state: "preparing", message: "Loading the speech model"))
  let locale = try await prepareSpeechModel(localeIdentifier: options.locale, writer: writer)

  var transcribers: [CaptureCore.Stream: StreamTranscriber] = [:]
  for stream in options.streams {
    let transcriber = try await StreamTranscriber(stream: stream, locale: locale, writer: writer)
    try await transcriber.start()
    transcribers[stream] = transcriber
  }

  let clock = CaptureClock()
  if options.usesFiles {
    writer.send(.ready(startedAtMs: clock.startedAtMs, streams: options.streams, locale: locale.identifier))
    // Play the files side by side, then finish.
    try await withThrowingTaskGroup(of: Void.self) { group in
      for (stream, path) in [(CaptureCore.Stream.system, options.systemFile), (.mic, options.micFile)] {
        guard let path, let transcriber = transcribers[stream] else { continue }
        group.addTask { try await playFile(path: path, clock: clock, onAudio: transcriber.feed) }
      }
      try await group.waitForAll()
    }
  } else {
    var system: SystemAudioTap?
    var mic: MicCapture?
    if let transcriber = transcribers[.system] {
      system = SystemAudioTap(
        clock: clock, onAudio: transcriber.feed,
        onSilence: {
          let app = responsibleAppName()
          writer.send(.warning(
            code: "no_system_audio",
            message: "No sound from other apps so far. If people in the call are talking, \(app) may not have System Audio Recording permission.",
            fix: systemAudioFix(app: app)))
        })
      try system?.start()
    }
    if let transcriber = transcribers[.mic] {
      mic = MicCapture(clock: clock, onAudio: transcriber.feed)
      try mic?.start()
    }
    writer.send(.ready(startedAtMs: clock.startedAtMs, streams: options.streams, locale: locale.identifier))
    log("capturing \(options.streams.map(\.rawValue).joined(separator: " + ")) for meeting \(options.meetingId ?? "-")")

    watchStdin()
    for await reason in stopRequests {
      log("stopping: \(reason)")
      break
    }
    mic?.stop()
    system?.stop()
  }

  // Transcribe what's left and print the last final lines.
  for transcriber in transcribers.values { await transcriber.finish() }
  writer.send(.stopped)
  exit(0)
} catch {
  fail(error)
}
