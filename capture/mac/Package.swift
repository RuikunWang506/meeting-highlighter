// swift-tools-version:6.2
// The Mac capture helper, `mh-capture`. See README.md.
import PackageDescription

let package = Package(
  name: "mh-capture",
  // SpeechAnalyzer / SpeechTranscriber need macOS 26.
  platforms: [.macOS("26.0")],
  products: [.executable(name: "mh-capture", targets: ["mh-capture"])],
  targets: [
    // Logic that can be tested without permissions or live audio.
    .target(name: "CaptureCore"),
    // The command-line tool: audio capture, transcription, output.
    // Info.plist is embedded in the binary (a command-line tool has no app
    // bundle): it carries the usage texts macOS shows in permission prompts.
    .executableTarget(
      name: "mh-capture",
      dependencies: ["CaptureCore"],
      exclude: ["Info.plist"],
      linkerSettings: [
        .unsafeFlags([
          "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist",
          "-Xlinker", "\(Context.packageDirectory)/Sources/mh-capture/Info.plist",
        ])
      ]
    ),
    // With only the Command Line Tools (no Xcode), run these with `./test.sh`,
    // which adds the path to Swift Testing that SwiftPM doesn't find by itself.
    .testTarget(name: "CaptureCoreTests", dependencies: ["CaptureCore"]),
  ],
  // Swift 5 language mode: Swift 6's strict concurrency checks would force a lot of
  // extra annotations around AVFoundation and Core Audio callbacks.
  swiftLanguageModes: [.v5]
)
