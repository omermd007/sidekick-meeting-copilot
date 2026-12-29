// Sidekick macOS Audio Helper — adapted from FrigadeHQ/yogurt (MIT License).
// Captures the microphone (AVAudioEngine without voice processing so Meet/Zoom mics
// are never ducked) and macOS 14.4+ system audio (Core Audio Process Tap) as synchronized
// 16 kHz mono Float32 PCM 50 ms frames (800 samples) streamed to stdout.
//
// Usage: sidekick-audio record
// stdout: JSON line followed by raw binary Float32LE PCM for "pcm" messages:
//   {"t":"ready","systemAudio":bool}
//   {"t":"pcm","track":"me"|"them","ms":<int>,"n":800} + 3200 bytes Float32LE
//   {"t":"level","me":0..1,"them":0..1}
//   {"t":"warn","code":"no-system-audio"|"no-mic"|"device-changed"}
// stdin: pause | resume | stop (EOF also exits cleanly).
import AVFoundation
import CoreAudio
import Darwin
import Foundation

signal(SIGPIPE, SIG_IGN)
setvbuf(stderr, nil, _IONBF, 0)

func log(_ s: String) {
  FileHandle.standardError.write((s + "\n").data(using: .utf8)!)
}
func fail(_ s: String) -> Never {
  log(s)
  exit(1)
}

let outQ = DispatchQueue(label: "sidekick.audio.out")
let work = DispatchQueue(label: "sidekick.audio.work")
let started = Date()
let startedHost = mach_absolute_time()
let hostMsPerTick: Double = {
  var tb = mach_timebase_info_data_t()
  mach_timebase_info(&tb)
  return Double(tb.numer) / Double(tb.denom) / 1e6
}()

func nowMs() -> Double { Date().timeIntervalSince(started) * 1000 }
func hostMs(_ host: UInt64) -> Double { (Double(host) - Double(startedHost)) * hostMsPerTick }

func writeAll(_ d: Data) -> Bool {
  d.withUnsafeBytes { (p: UnsafeRawBufferPointer) -> Bool in
    var off = 0
    while off < p.count {
      let r = Darwin.write(1, p.baseAddress! + off, p.count - off)
      if r < 0 {
        if errno == EINTR { continue }
        return false
      }
      off += r
    }
    return true
  }
}

var globalRecorder: Recorder?

func send(_ obj: [String: Any], payload: Data? = nil) {
  guard var d = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]) else { return }
  d.append(10)
  if let payload { d.append(payload) }
  outQ.async {
    if !writeAll(d) {
      work.async { globalRecorder?.finish() }
    }
  }
}

let mono16 = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!

func mono(_ b: AVAudioPCMBuffer, firstOnly: Bool) -> AVAudioPCMBuffer? {
  let n = Int(b.frameLength)
  guard n > 0 else { return nil }
  let ch = Int(b.format.channelCount)
  guard ch > 0 else { return nil }
  guard let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: b.format.sampleRate, channels: 1, interleaved: false),
        let out = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(n)) else { return nil }
  out.frameLength = AVAudioFrameCount(n)
  let dst = out.floatChannelData![0]
  if b.format.isInterleaved {
    guard let src = b.audioBufferList.pointee.mBuffers.mData?.assumingMemoryBound(to: Float.self) else { return nil }
    if firstOnly || ch == 1 {
      for i in 0..<n { dst[i] = src[i * ch] }
    } else {
      let inv = 1.0 / Float(ch)
      for i in 0..<n {
        var s: Float = 0
        for c in 0..<ch { s += src[i * ch + c] }
        dst[i] = s * inv
      }
    }
  } else {
    guard let src = b.floatChannelData else { return nil }
    if firstOnly || ch == 1 {
      memcpy(dst, src[0], n * MemoryLayout<Float>.size)
    } else {
      let inv = 1.0 / Float(ch)
      for i in 0..<n {
        var s: Float = 0
        for c in 0..<ch { s += src[c][i] }
        dst[i] = s * inv
      }
    }
  }
  return out
}

func convert(_ conv: AVAudioConverter, _ input: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
  let ratio = conv.outputFormat.sampleRate / input.format.sampleRate
  let cap = AVAudioFrameCount(ceil(Double(input.frameLength) * ratio)) + 32
  guard let out = AVAudioPCMBuffer(pcmFormat: conv.outputFormat, frameCapacity: cap) else { return nil }
  var supplied = false
  var err: NSError?
  conv.convert(to: out, error: &err) { _, status in
    if supplied {
      status.pointee = .noDataNow
      return nil
    }
    supplied = true
    status.pointee = .haveData
    return input
  }
  return err == nil && out.frameLength > 0 ? out : nil
}

// MARK: - Resampled 16 kHz streaming track

final class StreamTrack {
  let name: String
  var srcRate: Double = 0
  var conv16: AVAudioConverter?
  var pending: [Float] = []
  var baseMs: Double?
  var sentSince: Int64 = 0
  var lastHeardEnd: Double?
  var sumSq: Double = 0
  var count: Int = 0

  init(_ name: String) { self.name = name }

  func resync() {
    pending.removeAll(keepingCapacity: true)
    baseMs = nil
  }

  func append(_ buf: AVAudioPCMBuffer, heardMs: Double? = nil) {
    if let heard = heardMs {
      if let last = lastHeardEnd, heard - last > 250 { resync() }
      lastHeardEnd = heard + Double(buf.frameLength) / buf.format.sampleRate * 1000
    }
    if buf.format.sampleRate != srcRate {
      srcRate = buf.format.sampleRate
      conv16 = AVAudioConverter(from: buf.format, to: mono16)
    }
    if baseMs == nil {
      baseMs = max(0, heardMs ?? (nowMs() - Double(buf.frameLength) / buf.format.sampleRate * 1000))
      sentSince = 0
    }
    guard let c = conv16, let b = convert(c, buf), b.frameLength > 0 else { return }
    let p = b.floatChannelData![0]
    let n = Int(b.frameLength)
    for i in 0..<n {
      let x = p[i]
      pending.append(x)
      sumSq += Double(x * x)
    }
    count += n
    // 50 ms frames (800 samples @ 16 kHz)
    while pending.count >= 800 {
      emit(800)
    }
  }

  func emit(_ n: Int) {
    guard n > 0, let base = baseMs else { return }
    let chunk = Array(pending.prefix(n))
    pending.removeFirst(n)
    let ms = (base + Double(sentSince) / 16.0).rounded()
    sentSince += Int64(n)
    let payload = chunk.withUnsafeBufferPointer { Data(buffer: $0) }
    send(["t": "pcm", "track": name, "ms": Int(ms), "n": n], payload: payload)
  }

  func level() -> Double {
    defer {
      sumSq = 0
      count = 0
    }
    guard count > 0 else { return 0 }
    let db = 20.0 * log10(sqrt(sumSq / Double(count)) + 1e-9)
    return ((min(1.0, max(0.0, (db + 60.0) / 50.0))) * 1000.0).rounded() / 1000.0
  }
}

// MARK: - Core Audio helpers

let systemObj = AudioObjectID(kAudioObjectSystemObject)

func address(_ sel: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(mSelector: sel, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

func audioProcesses() -> [AudioObjectID] {
  var a = address(kAudioHardwarePropertyProcessObjectList)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(systemObj, &a, 0, nil, &size) == noErr, size > 0 else { return [] }
  var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(systemObj, &a, 0, nil, &size, &ids) == noErr else { return [] }
  return ids
}

func pidOf(_ obj: AudioObjectID) -> pid_t {
  var a = address(kAudioProcessPropertyPID), v: pid_t = 0, size = UInt32(MemoryLayout<pid_t>.size)
  _ = AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &v)
  return v
}

func processObject(pid: pid_t) -> AudioObjectID? {
  var a = address(kAudioHardwarePropertyTranslatePIDToProcessObject)
  var p = pid, obj = AudioObjectID(kAudioObjectUnknown), size = UInt32(MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(systemObj, &a, UInt32(MemoryLayout<pid_t>.size), &p, &size, &obj) == noErr,
        obj != kAudioObjectUnknown else { return nil }
  return obj
}

func excludedProcesses() -> [AudioObjectID] {
  let me = getpid()
  var out = Set<AudioObjectID>()
  if let o = processObject(pid: me) { out.insert(o) }
  for obj in audioProcesses() {
    if pidOf(obj) == me { out.insert(obj) }
  }
  return Array(out)
}

func defaultOutputUID() -> String? {
  var a = address(kAudioHardwarePropertyDefaultOutputDevice), dev = AudioObjectID(0), size = UInt32(MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(systemObj, &a, 0, nil, &size, &dev) == noErr, dev != kAudioObjectUnknown else { return nil }
  var ua = address(kAudioDevicePropertyDeviceUID), uid: Unmanaged<CFString>?, us = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  guard AudioObjectGetPropertyData(dev, &ua, 0, nil, &us, &uid) == noErr, let uid else { return nil }
  return uid.takeRetainedValue() as String
}

func audioCapturePermission() -> Int {
  typealias Preflight = @convention(c) (CFString, CFDictionary?) -> Int
  guard let h = dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_NOW),
        let sym = dlsym(h, "TCCAccessPreflight") else { return 2 }
  return unsafeBitCast(sym, to: Preflight.self)("kTCCServiceAudioCapture" as CFString, nil)
}

func requestAudioCapture(_ done: @escaping (Bool) -> Void) {
  typealias Request = @convention(c) (CFString, CFDictionary?, @escaping @convention(block) (Bool) -> Void) -> Void
  guard let h = dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_NOW),
        let sym = dlsym(h, "TCCAccessRequest") else {
    done(true)
    return
  }
  unsafeBitCast(sym, to: Request.self)("kTCCServiceAudioCapture" as CFString, nil, done)
}

// MARK: - System Audio Process Tap (macOS 14.4+)

final class SystemAudio {
  var tap = AudioObjectID(kAudioObjectUnknown)
  var agg = AudioObjectID(kAudioObjectUnknown)
  var proc: AudioDeviceIOProcID?
  let onBuffer: (AVAudioPCMBuffer, Double?) -> Void
  var onRateChange: (() -> Void)?
  var rate: Float64 = 0
  var listeners: [(AudioObjectID, AudioObjectPropertyAddress, AudioObjectPropertyListenerBlock)] = []

  init(onBuffer: @escaping (AVAudioPCMBuffer, Double?) -> Void) { self.onBuffer = onBuffer }

  static func nominalRate(_ dev: AudioObjectID) -> Float64? {
    var a = address(kAudioDevicePropertyNominalSampleRate), r = Float64(0), size = UInt32(MemoryLayout<Float64>.size)
    return AudioObjectGetPropertyData(dev, &a, 0, nil, &size, &r) == noErr && r > 0 ? r : nil
  }

  static func tapRate(_ tap: AudioObjectID) -> Float64? {
    var a = address(kAudioTapPropertyFormat), d = AudioStreamBasicDescription(), size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    return AudioObjectGetPropertyData(tap, &a, 0, nil, &size, &d) == noErr && d.mSampleRate > 0 ? d.mSampleRate : nil
  }

  func start() -> Bool {
    let desc = CATapDescription(stereoGlobalTapButExcludeProcesses: excludedProcesses())
    desc.uuid = UUID()
    desc.name = "Sidekick"
    desc.isPrivate = true
    desc.muteBehavior = .unmuted
    var err = AudioHardwareCreateProcessTap(desc, &tap)
    guard err == noErr else {
      log("tap failed: \(err)")
      tap = AudioObjectID(kAudioObjectUnknown)
      return false
    }

    var fa = address(kAudioTapPropertyFormat), asbd = AudioStreamBasicDescription(), size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    err = AudioObjectGetPropertyData(tap, &fa, 0, nil, &size, &asbd)
    guard err == noErr else {
      log("tap format failed: \(err)")
      stop()
      return false
    }

    guard let outUID = defaultOutputUID() else {
      log("no output device")
      stop()
      return false
    }

    let dict: [String: Any] = [
      kAudioAggregateDeviceNameKey: "Sidekick",
      kAudioAggregateDeviceUIDKey: UUID().uuidString,
      kAudioAggregateDeviceMainSubDeviceKey: outUID,
      kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outUID]],
      kAudioAggregateDeviceIsPrivateKey: true,
      kAudioAggregateDeviceIsStackedKey: false,
      kAudioAggregateDeviceTapAutoStartKey: false,
      kAudioAggregateDeviceTapListKey: [[kAudioSubTapUIDKey: desc.uuid.uuidString, kAudioSubTapDriftCompensationKey: true]],
    ]
    err = AudioHardwareCreateAggregateDevice(dict as CFDictionary, &agg)
    guard err == noErr else {
      log("aggregate device failed: \(err)")
      agg = AudioObjectID(kAudioObjectUnknown)
      stop()
      return false
    }

    if let r = SystemAudio.nominalRate(agg), r != asbd.mSampleRate {
      asbd.mSampleRate = r
    }
    guard let format = AVAudioFormat(streamDescription: &asbd) else {
      log("tap AVAudioFormat failed")
      stop()
      return false
    }
    rate = asbd.mSampleRate

    let tapRate0 = SystemAudio.tapRate(tap)
    watch(agg, kAudioDevicePropertyNominalSampleRate) { [weak self] in
      guard let self, let r = SystemAudio.nominalRate(self.agg), r != self.rate else { return }
      self.onRateChange?()
    }
    watch(tap, kAudioTapPropertyFormat) { [weak self] in
      guard let self, let r = SystemAudio.tapRate(self.tap), r != tapRate0 else { return }
      self.onRateChange?()
    }

    let onBuffer = self.onBuffer
    err = AudioDeviceCreateIOProcIDWithBlock(&proc, agg, nil) { _, inData, inTime, _, _ in
      let list = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inData))
      guard format.isInterleaved || format.channelCount == 1,
            let tapBuf = list.last(where: { $0.mNumberChannels == format.channelCount }) else { return }
      var one = AudioBufferList(mNumberBuffers: 1, mBuffers: tapBuf)
      guard let b = AVAudioPCMBuffer(pcmFormat: format, bufferListNoCopy: &one, deallocator: nil),
            let m = mono(b, firstOnly: false) else { return }
      let heard: Double? = inTime.pointee.mFlags.contains(.hostTimeValid) ? hostMs(inTime.pointee.mHostTime) : nil
      work.async { onBuffer(m, heard) }
    }
    guard err == noErr else {
      log("io proc failed: \(err)")
      stop()
      return false
    }
    err = AudioDeviceStart(agg, proc)
    guard err == noErr else {
      log("AudioDeviceStart failed: \(err)")
      stop()
      return false
    }
    return true
  }

  func watch(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector, _ fn: @escaping () -> Void) {
    var a = address(sel)
    let block: AudioObjectPropertyListenerBlock = { _, _ in fn() }
    if AudioObjectAddPropertyListenerBlock(obj, &a, work, block) == noErr {
      listeners.append((obj, a, block))
    }
  }

  func stop() {
    for (obj, a, block) in listeners {
      var a = a
      AudioObjectRemovePropertyListenerBlock(obj, &a, work, block)
    }
    listeners = []
    if agg != kAudioObjectUnknown {
      if let proc {
        AudioDeviceStop(agg, proc)
        AudioDeviceDestroyIOProcID(agg, proc)
      }
      AudioHardwareDestroyAggregateDevice(agg)
    }
    if tap != kAudioObjectUnknown {
      AudioHardwareDestroyProcessTap(tap)
    }
    proc = nil
    agg = AudioObjectID(kAudioObjectUnknown)
    tap = AudioObjectID(kAudioObjectUnknown)
  }
}

// MARK: - Microphone

final class Mic {
  var engine: AVAudioEngine?
  let onBuffer: (AVAudioPCMBuffer) -> Void

  init(onBuffer: @escaping (AVAudioPCMBuffer) -> Void) { self.onBuffer = onBuffer }

  private func matchRate(_ au: AudioUnit) {
    var hw = AudioStreamBasicDescription(), client = AudioStreamBasicDescription()
    var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    guard AudioUnitGetProperty(au, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 1, &hw, &size) == noErr,
          hw.mSampleRate > 0 else { return }
    size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    guard AudioUnitGetProperty(au, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &client, &size) == noErr,
          client.mSampleRate != hw.mSampleRate else { return }
    client.mSampleRate = hw.mSampleRate
    _ = AudioUnitSetProperty(au, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &client, size)
  }

  private func installTap(_ e: AVAudioEngine) -> Bool {
    let input = e.inputNode
    if let au = input.audioUnit { matchRate(au) }
    let fmt = input.inputFormat(forBus: 0)
    guard fmt.sampleRate > 0, fmt.channelCount > 0 else { return false }
    let onBuffer = self.onBuffer
    input.installTap(onBus: 0, bufferSize: AVAudioFrameCount(fmt.sampleRate / 20), format: nil) { b, _ in
      guard let m = mono(b, firstOnly: true) else { return }
      work.async { onBuffer(m) }
    }
    return true
  }

  func start() -> Bool {
    let e = AVAudioEngine()
    guard installTap(e) else { return false }
    e.prepare()
    do {
      try e.start()
      engine = e
      return true
    } catch {
      log("mic start failed: \(error.localizedDescription)")
      e.inputNode.removeTap(onBus: 0)
      return false
    }
  }

  func restart() -> Bool {
    guard let e = engine else { return start() }
    if e.isRunning { return true }
    e.inputNode.removeTap(onBus: 0)
    guard installTap(e) else { return false }
    e.prepare()
    do {
      try e.start()
      return true
    } catch {
      return false
    }
  }

  func stop() {
    guard let e = engine else { return }
    e.inputNode.removeTap(onBus: 0)
    e.stop()
    engine = nil
  }
}

// MARK: - Recorder coordinator

final class Recorder {
  let me = StreamTrack("me")
  let them = StreamTrack("them")
  var mic: Mic!
  var sys: SystemAudio!
  var paused = false
  var finishing = false
  var sysAllowed = true
  var timer: DispatchSourceTimer?
  var sysRebuild: DispatchWorkItem?
  var micRebuild: DispatchWorkItem?

  init() {
    mic = Mic { [unowned self] b in
      if !self.paused && !self.finishing { self.me.append(b) }
    }
    sys = SystemAudio { [unowned self] b, heard in
      if !self.paused && !self.finishing { self.them.append(b, heardMs: heard) }
    }
    sys.onRateChange = { [unowned self] in self.rebuildSystem() }
  }

  func start() {
    if !mic.start() {
      send(["t": "warn", "code": "no-mic"])
    }
    startSystem()

    let t = DispatchSource.makeTimerSource(queue: work)
    t.schedule(deadline: .now() + 0.1, repeating: 0.1)
    t.setEventHandler { [unowned self] in
      if self.finishing { return }
      send(["t": "level", "me": self.paused ? 0 : self.me.level(), "them": self.paused ? 0 : self.them.level()])
    }
    t.resume()
    timer = t

    listen(kAudioHardwarePropertyDefaultOutputDevice) { [unowned self] in self.rebuildSystem() }
    listen(kAudioHardwarePropertyDefaultInputDevice) { [unowned self] in self.rebuildMic() }
    NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: nil) { [weak self] n in
      guard let self, (n.object as? AVAudioEngine) === self.mic.engine else { return }
      work.async { self.restartMic() }
    }
  }

  func startSystem() {
    switch audioCapturePermission() {
    case 1:
      sysAllowed = false
      send(["t": "warn", "code": "no-system-audio"])
      send(["t": "ready", "systemAudio": false])
    case 0:
      let ok = sys.start()
      if !ok { send(["t": "warn", "code": "no-system-audio"]) }
      send(["t": "ready", "systemAudio": ok])
    default:
      requestAudioCapture { ok in
        work.async {
          if !ok {
            self.sysAllowed = false
            send(["t": "warn", "code": "no-system-audio"])
            send(["t": "ready", "systemAudio": false])
            return
          }
          let startedOk = !self.finishing && self.sys.start()
          if !startedOk { send(["t": "warn", "code": "no-system-audio"]) }
          send(["t": "ready", "systemAudio": startedOk])
        }
      }
    }
  }

  func listen(_ sel: AudioObjectPropertySelector, _ fn: @escaping () -> Void) {
    var a = address(sel)
    AudioObjectAddPropertyListenerBlock(systemObj, &a, work) { _, _ in fn() }
  }

  func rebuildSystem() {
    sysRebuild?.cancel()
    let item = DispatchWorkItem { [unowned self] in
      guard !self.finishing, self.sysAllowed else { return }
      self.sys.stop()
      self.them.resync()
      if !self.sys.start() { send(["t": "warn", "code": "no-system-audio"]) }
      send(["t": "warn", "code": "device-changed"])
    }
    sysRebuild = item
    work.asyncAfter(deadline: .now() + 0.3, execute: item)
  }

  func restartMic() {
    guard !finishing else { return }
    me.resync()
    if !mic.restart() { rebuildMic() }
    else { send(["t": "warn", "code": "device-changed"]) }
  }

  func rebuildMic() {
    micRebuild?.cancel()
    let item = DispatchWorkItem { [unowned self] in
      guard !self.finishing else { return }
      self.mic.stop()
      self.me.resync()
      if !self.mic.start() { send(["t": "warn", "code": "no-mic"]) }
      else { send(["t": "warn", "code": "device-changed"]) }
    }
    micRebuild = item
    work.asyncAfter(deadline: .now() + 0.3, execute: item)
  }

  func command(_ c: String) {
    switch c {
    case "pause":
      paused = true
      me.resync()
      them.resync()
    case "resume":
      paused = false
      me.resync()
      them.resync()
    case "stop":
      finish()
    default:
      break
    }
  }

  func finish() {
    if finishing { return }
    finishing = true
    timer?.cancel()
    sysRebuild?.cancel()
    micRebuild?.cancel()
    mic.stop()
    sys.stop()
    outQ.sync {}
    exit(0)
  }
}

let cli = Array(CommandLine.arguments.dropFirst())
guard cli.first == "record" else {
  fail("usage: sidekick-audio record")
}

switch AVCaptureDevice.authorizationStatus(for: .audio) {
case .notDetermined:
  let s = DispatchSemaphore(value: 0)
  var ok = false
  AVCaptureDevice.requestAccess(for: .audio) {
    ok = $0
    s.signal()
  }
  s.wait()
  if !ok { send(["t": "warn", "code": "no-mic"]) }
case .denied, .restricted:
  send(["t": "warn", "code": "no-mic"])
default:
  break
}

let recorder = Recorder()
globalRecorder = recorder
work.async { recorder.start() }

Thread.detachNewThread {
  while let line = readLine() {
    let c = line.trimmingCharacters(in: .whitespaces)
    if !c.isEmpty { work.async { recorder.command(c) } }
  }
  work.async { recorder.finish() }
}

dispatchMain()
