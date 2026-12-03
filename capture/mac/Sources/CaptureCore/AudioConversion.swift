// Converts captured audio (e.g. 48 kHz float from the system audio tap or the mic)
// to the format the speech analyzer wants (e.g. 16 kHz, mono, 16-bit).
@preconcurrency import AVFAudio

public final class AudioConverter {
  public let outputFormat: AVAudioFormat
  private var converter: AVAudioConverter?
  private var inputFormat: AVAudioFormat?

  public init(outputFormat: AVAudioFormat) {
    self.outputFormat = outputFormat
  }

  public enum ConversionError: Error {
    case cannotCreateConverter
    case failed(String)
  }

  /// Convert one buffer. The input format may change between calls (e.g. when
  /// the mic changes); the converter is rebuilt when it does.
  public func convert(_ buffer: AVAudioPCMBuffer) throws -> AVAudioPCMBuffer {
    if buffer.format == outputFormat { return buffer }
    if converter == nil || inputFormat != buffer.format {
      guard let newConverter = AVAudioConverter(from: buffer.format, to: outputFormat) else {
        throw ConversionError.cannotCreateConverter
      }
      // Keep the sample rate conversion's quality reasonable without adding delay.
      newConverter.primeMethod = .none
      converter = newConverter
      inputFormat = buffer.format
    }
    guard let converter else { throw ConversionError.cannotCreateConverter }

    let ratio = outputFormat.sampleRate / buffer.format.sampleRate
    let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 16
    guard let output = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: capacity) else {
      throw ConversionError.failed("could not allocate the output buffer")
    }

    // AVAudioConverter pulls input through this block. We hand over our one
    // buffer, then say "no more data for now" so it returns what it has.
    var handedOver = false
    var conversionError: NSError?
    let status = converter.convert(to: output, error: &conversionError) { _, inputStatus in
      if handedOver {
        inputStatus.pointee = .noDataNow
        return nil
      }
      handedOver = true
      inputStatus.pointee = .haveData
      return buffer
    }
    if status == .error {
      throw ConversionError.failed(conversionError?.localizedDescription ?? "unknown error")
    }
    return output
  }
}

/// True if any sample is not exactly zero. A Core Audio tap without
/// permission delivers exact zeros, while a quiet call still has tiny values.
/// Non-float buffers count as sound (we don't guess).
public func containsSound(_ buffer: AVAudioPCMBuffer) -> Bool {
  guard let channels = buffer.floatChannelData else { return true }
  for channel in 0..<Int(buffer.format.channelCount) {
    let samples = channels[channel]
    for index in 0..<Int(buffer.frameLength) where samples[index] != 0 { return true }
  }
  return false
}
