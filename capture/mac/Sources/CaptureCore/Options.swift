// Command-line options for mh-capture.
import Foundation

public struct Options: Equatable, Sendable {
  public var meetingId: String?
  public var locale = "en-US"
  public var captureSystem = true
  public var captureMic = true
  /// Test mode: transcribe audio files at real speed instead of live audio,
  /// as if they were the system audio and/or the mic. Needs no Screen
  /// Recording or Microphone permission.
  public var systemFile: String?
  public var micFile: String?

  /// True when reading audio files instead of capturing live audio.
  public var usesFiles: Bool { systemFile != nil || micFile != nil }

  public init() {}

  public static let usage = """
    Usage: mh-capture --meeting-id <id> [--locale en-US] [--no-mic] [--no-system]
           mh-capture [--system-file <audio file>] [--mic-file <audio file>] [--locale en-US]

    Captures system audio (speaker "Others") and the microphone (speaker "Me"),
    transcribes both on this Mac, and prints one JSON event per line on stdout.
    --system-file / --mic-file transcribe audio files at real speed instead of
    live audio (for testing without permissions).
    """

  public struct ParseError: Error, Equatable {
    public let message: String
  }

  public static func parse(_ arguments: [String]) throws(ParseError) -> Options {
    var options = Options()
    var index = 0

    // Reads the value after a flag, e.g. the "en-US" in "--locale en-US".
    func value(for flag: String) throws(ParseError) -> String {
      index += 1
      guard index < arguments.count, !arguments[index].hasPrefix("--") else {
        throw ParseError(message: "\(flag) needs a value")
      }
      return arguments[index]
    }

    while index < arguments.count {
      let argument = arguments[index]
      switch argument {
      case "--meeting-id": options.meetingId = try value(for: argument)
      case "--locale": options.locale = try value(for: argument)
      case "--no-mic": options.captureMic = false
      case "--no-system": options.captureSystem = false
      case "--system-file": options.systemFile = try value(for: argument)
      case "--mic-file": options.micFile = try value(for: argument)
      default:
        throw ParseError(message: "Unknown argument: \(argument)")
      }
      index += 1
    }

    if !options.usesFiles {
      if options.meetingId == nil { throw ParseError(message: "--meeting-id is required") }
      if !options.captureSystem && !options.captureMic {
        throw ParseError(message: "--no-mic and --no-system together leave nothing to capture")
      }
    }
    return options
  }

  /// The streams that will be transcribed.
  public var streams: [Stream] {
    if usesFiles {
      return Stream.allCases.filter { $0 == .system ? systemFile != nil : micFile != nil }
    }
    return Stream.allCases.filter { $0 == .system ? captureSystem : captureMic }
  }
}
