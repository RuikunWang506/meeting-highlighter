// System audio ("Others") through a Core Audio process tap (macOS 14.2+).
//
// Steps, following Apple's "Capturing system audio with Core Audio taps":
//   1. Describe a tap of everything the Mac plays, except this process.
//   2. Create the tap (AudioHardwareCreateProcessTap).
//   3. Create a private aggregate device that contains the tap. Audio is read
//      from an aggregate device, not from the tap itself.
//   4. Register a callback (an "IO proc") on the aggregate device and start it.
// The first start asks for System Audio Recording permission (for the app
// that launched us, e.g. Terminal). Stopping undoes the steps in reverse.
@preconcurrency import AVFAudio
import CoreAudio
import Darwin
import CaptureCore
import Foundation

final class SystemAudioTap {
  private let clock: CaptureClock
  private let onAudio: (AVAudioPCMBuffer, Double) -> Void
  /// Called once if only exact silence arrived in the first seconds (see `checkForSilence`).
  private let onSilence: () -> Void
  private let queue = DispatchQueue(label: "mh-capture.system-audio")

  private var tapID = AudioObjectID(kAudioObjectUnknown)
  private var aggregateID = AudioObjectID(kAudioObjectUnknown)
  private var procID: AudioDeviceIOProcID?
  private var format: AVAudioFormat?
  /// True once any sample that isn't exactly zero has arrived. Read and written on `queue`.
  private var heardSound = false

  init(clock: CaptureClock, onAudio: @escaping (AVAudioPCMBuffer, Double) -> Void, onSilence: @escaping () -> Void) {
    self.clock = clock
    self.onAudio = onAudio
    self.onSilence = onSilence
  }

  /// Fails early if macOS already says no. There is no public API for this, so
  /// it uses TCC's private preflight call when available (as AudioCap does).
  /// If that call isn't there or the answer is "not decided yet", capture goes
  /// ahead and macOS asks the user when the tap starts.
  static func checkPermission() throws {
    guard AudioCapturePermission.preflight() == .denied else { return }
    let app = responsibleAppName()
    throw CaptureError.permission(
      permission: "system_audio_recording",
      message: "\(app) needs System Audio Recording permission to hear the other people in the call.",
      fix: systemAudioFix(app: app)
    )
  }

  func start() throws {
    // 1. Everything the Mac plays, mixed to mono, except our own process.
    //    (We play nothing, but this keeps any future sounds of ours out.)
    let ownProcess = try? processObject(for: getpid())
    let excluded = ownProcess.map { $0 == kAudioObjectUnknown ? [] : [$0] } ?? []
    let description = CATapDescription(monoGlobalTapButExcludeProcesses: excluded)
    description.uuid = UUID()
    description.name = "mh-capture system audio"
    description.isPrivate = true  // visible only to this process
    description.muteBehavior = .unmuted  // you still hear the call normally

    // 2. The tap.
    try check(AudioHardwareCreateProcessTap(description, &tapID), "create the system audio tap")
    var streamDescription = try tapFormat()
    guard let format = AVAudioFormat(streamDescription: &streamDescription) else {
      throw CaptureError.failed(code: "capture_failed", message: "The system audio tap has an unsupported format.")
    }
    self.format = format

    // 3. A private aggregate device holding the tap, clocked by the current output device.
    let outputUID = try defaultOutputDeviceUID()
    let aggregate: [String: Any] = [
      kAudioAggregateDeviceNameKey: "mh-capture",
      kAudioAggregateDeviceUIDKey: UUID().uuidString,
      kAudioAggregateDeviceMainSubDeviceKey: outputUID,
      kAudioAggregateDeviceIsPrivateKey: true,
      kAudioAggregateDeviceIsStackedKey: false,
      // Not "tapautostart": with it, starting waits until some app plays
      // audio, which would hang while the call is silent.
      kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outputUID]],
      kAudioAggregateDeviceTapListKey: [
        [kAudioSubTapUIDKey: description.uuid.uuidString, kAudioSubTapDriftCompensationKey: true]
      ],
    ]
    try check(
      AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &aggregateID),
      "create the audio device for the tap")

    // 4. The callback gets each block of tapped audio, on our own queue (not the real-time audio thread).
    try check(
      AudioDeviceCreateIOProcIDWithBlock(&procID, aggregateID, queue) { [weak self] _, inputData, inputTime, _, _ in
        self?.receive(inputData, at: inputTime)
      }, "register the system audio callback")
    try check(AudioDeviceStart(aggregateID, procID), "start system audio capture")

    queue.asyncAfter(deadline: .now() + 10) { [weak self] in self?.checkForSilence() }
  }

  func stop() {
    if let procID {
      AudioDeviceStop(aggregateID, procID)
      AudioDeviceDestroyIOProcID(aggregateID, procID)
    }
    procID = nil
    if aggregateID != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(aggregateID) }
    aggregateID = AudioObjectID(kAudioObjectUnknown)
    if tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tapID) }
    tapID = AudioObjectID(kAudioObjectUnknown)
  }

  deinit { stop() }

  // MARK: - Receiving audio

  private func receive(_ bufferList: UnsafePointer<AudioBufferList>, at time: UnsafePointer<AudioTimeStamp>) {
    guard let format,
      // Wraps Core Audio's memory without copying. It is only valid during this
      // call, which is fine: the transcriber converts (copies) it right away.
      let buffer = AVAudioPCMBuffer(pcmFormat: format, bufferListNoCopy: bufferList, deallocator: nil),
      buffer.frameLength > 0
    else { return }

    if !heardSound { heardSound = containsSound(buffer) }

    // When the audio was captured, on the host clock if the timestamp has it.
    let stamp = time.pointee
    let hostSeconds: Double
    if stamp.mFlags.contains(.hostTimeValid) {
      hostSeconds = AVAudioTime.seconds(forHostTime: stamp.mHostTime)
    } else {
      let duration = Double(buffer.frameLength) / format.sampleRate
      hostSeconds = AVAudioTime.seconds(forHostTime: mach_absolute_time()) - duration
    }
    onAudio(buffer, clock.seconds(sinceStartForHostSeconds: hostSeconds))
  }

  /// Without permission, macOS doesn't fail: the tap just delivers exact zeros.
  /// Real quiet from a call still has tiny non-zero values, so only exact
  /// silence for 10 s is reported (it can also mean nothing is playing yet).
  private func checkForSilence() {
    if !heardSound && procID != nil { onSilence() }
  }

  // MARK: - Core Audio helpers

  private func check(_ status: OSStatus, _ action: String) throws {
    guard status == noErr else {
      throw CaptureError.failed(code: "capture_failed", message: "Could not \(action) (Core Audio error \(status)).")
    }
  }

  private func processObject(for pid: pid_t) throws -> AudioObjectID {
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
      mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var pid = pid
    var object = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    try check(
      AudioObjectGetPropertyData(
        AudioObjectID(kAudioObjectSystemObject), &address, UInt32(MemoryLayout<pid_t>.size), &pid, &size, &object),
      "look up this process")
    return object
  }

  private func tapFormat() throws -> AudioStreamBasicDescription {
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioTapPropertyFormat,
      mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var description = AudioStreamBasicDescription()
    var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    try check(AudioObjectGetPropertyData(tapID, &address, 0, nil, &size, &description), "read the tap's audio format")
    return description
  }

  private func defaultOutputDeviceUID() throws -> String {
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyDefaultOutputDevice,
      mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var device = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    try check(
      AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device),
      "find the audio output device")

    address.mSelector = kAudioDevicePropertyDeviceUID
    var uid: Unmanaged<CFString>?
    size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    try check(AudioObjectGetPropertyData(device, &address, 0, nil, &size, &uid), "read the output device's id")
    guard let uid else {
      throw CaptureError.failed(code: "capture_failed", message: "The audio output device has no id.")
    }
    return uid.takeRetainedValue() as String
  }
}

/// Where to grant System Audio Recording, for error messages.
func systemAudioFix(app: String) -> String {
  "Open System Settings > Privacy & Security > Screen & System Audio Recording, turn on \(app) under \"System Audio Recording Only\", then quit and reopen \(app) and start capture again."
}

/// Asks TCC (macOS's privacy database) whether audio capture is allowed, without
/// prompting. Private API, loaded at run time: if it's missing, the answer is
/// `.unknown` and nothing breaks.
enum AudioCapturePermission {
  case granted, denied, unknown

  static func preflight() -> AudioCapturePermission {
    typealias Preflight = @convention(c) (CFString, CFDictionary?) -> Int
    guard let tcc = dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_NOW),
      let symbol = dlsym(tcc, "TCCAccessPreflight")
    else { return .unknown }
    let preflight = unsafeBitCast(symbol, to: Preflight.self)
    switch preflight("kTCCServiceAudioCapture" as CFString, nil) {
    case 0: return .granted
    case 1: return .denied
    default: return .unknown  // not decided yet: macOS will ask on start
    }
  }
}
