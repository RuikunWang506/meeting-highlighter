// Audio sources: the microphone (AVAudioEngine) and audio files for testing.
// System audio (a Core Audio process tap) is in SystemAudioTap.swift.
// Each calls `onAudio(buffer, capturedAtSec)`.
@preconcurrency import AVFAudio
import CaptureCore
import Foundation

enum CaptureError: Error {
  case permission(permission: String, message: String, fix: String)
  case failed(code: String, message: String)
}

/// One clock for both streams: seconds since capture started, from the
/// system's host clock (the same clock audio timestamps use).
struct CaptureClock {
  let startHostSec: Double
  /// The same moment as wall-clock time, in ms since 1970, for the "ready" event.
  let startedAtMs: Int64

  init() {
    startHostSec = AVAudioTime.seconds(forHostTime: mach_absolute_time())
    startedAtMs = Int64(Date().timeIntervalSince1970 * 1000)
  }

  func seconds(sinceStartForHostSeconds hostSeconds: Double) -> Double {
    hostSeconds - startHostSec
  }
}

/// The app macOS asks about permissions: the one that started us (e.g. Terminal),
/// not this tool. A best guess from the environment, for error messages.
func responsibleAppName() -> String {
  switch ProcessInfo.processInfo.environment["TERM_PROGRAM"] {
  case "Apple_Terminal": return "Terminal"
  case "iTerm.app": return "iTerm"
  case "vscode": return "Visual Studio Code"
  case let other?: return other
  case nil: return "the app you started the server from (e.g. Terminal)"
  }
}

// System audio is in SystemAudioTap.swift.

// MARK: - Microphone

final class MicCapture {
  private let engine = AVAudioEngine()
  private let clock: CaptureClock
  private let onAudio: (AVAudioPCMBuffer, Double) -> Void

  init(clock: CaptureClock, onAudio: @escaping (AVAudioPCMBuffer, Double) -> Void) {
    self.clock = clock
    self.onAudio = onAudio
  }

  static func checkPermission() async throws {
    let app = responsibleAppName()
    let fix = "Open System Settings > Privacy & Security > Microphone, turn on \(app), then start capture again."
    switch AVAudioApplication.shared.recordPermission {
    case .granted:
      return
    case .undetermined:
      // Shows the system prompt. Without permission the mic would only give silence.
      if await AVAudioApplication.requestRecordPermission() { return }
    default:
      break
    }
    throw CaptureError.permission(
      permission: "microphone", message: "\(app) needs Microphone permission to transcribe what you say.", fix: fix)
  }

  func start() throws {
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      throw CaptureError.failed(code: "no_microphone", message: "No microphone input found.")
    }
    // A small buffer keeps latency low; the system may still choose a larger one.
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { [clock, onAudio] buffer, time in
      let capturedAt = clock.seconds(sinceStartForHostSeconds: AVAudioTime.seconds(forHostTime: time.hostTime))
      onAudio(buffer, capturedAt)
    }
    engine.prepare()
    try engine.start()
  }

  func stop() {
    engine.inputNode.removeTap(onBus: 0)
    engine.stop()
  }
}

// MARK: - Audio files (test mode)

/// Plays an audio file into a transcriber at real speed, in 100 ms pieces,
/// as if it were live audio. Returns when the file has been played.
func playFile(path: String, clock: CaptureClock, onAudio: (AVAudioPCMBuffer, Double) -> Void) async throws {
  let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
  let format = file.processingFormat
  let chunkFrames = AVAudioFrameCount(format.sampleRate / 10)
  let startHost = AVAudioTime.seconds(forHostTime: mach_absolute_time())
  var playedSec = 0.0
  while file.framePosition < file.length {
    guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: chunkFrames) else { break }
    try file.read(into: buffer, frameCount: chunkFrames)
    if buffer.frameLength == 0 { break }
    // Live audio arrives only after it has been recorded, so hand this piece
    // over when its last sample would have been heard, not when its first was.
    let pieceStartHost = startHost + playedSec
    playedSec += Double(buffer.frameLength) / format.sampleRate
    let waitSec = startHost + playedSec - AVAudioTime.seconds(forHostTime: mach_absolute_time())
    if waitSec > 0 { try await Task.sleep(for: .seconds(waitSec)) }
    onAudio(buffer, clock.seconds(sinceStartForHostSeconds: pieceStartHost))
  }
}
