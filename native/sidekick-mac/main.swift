// Sidekick macOS System Helper — adapted from FrigadeHQ/yogurt (MIT License).
// Checks/requests Microphone, System Audio Recording, and Accessibility permissions,
// and watches Google Meet, Zoom, Microsoft Teams, and Webex Accessibility trees to
// automatically identify active speaker names in real time.
//
// Usage:
//   sidekick-mac permissions
//   sidekick-mac mic-auth
//   sidekick-mac audio-auth
//   sidekick-mac ax-auth
//   sidekick-mac call-watch MS BUNDLE_ID...
import AVFoundation
import AppKit
import CoreAudio
import Foundation

func out(_ v: Any) {
  guard let data = try? JSONSerialization.data(withJSONObject: v, options: [.sortedKeys]) else { return }
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

func fail(_ msg: String) -> Never {
  FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
  exit(1)
}

func micStatus() -> String {
  switch AVCaptureDevice.authorizationStatus(for: .audio) {
  case .authorized: return "authorized"
  case .denied: return "denied"
  case .restricted: return "restricted"
  case .notDetermined: return "notDetermined"
  @unknown default: return "denied"
  }
}

let tcc = dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_NOW)

func audioCapturePermission() -> Int {
  typealias Preflight = @convention(c) (CFString, CFDictionary?) -> Int
  guard let h = tcc, let sym = dlsym(h, "TCCAccessPreflight") else { return 2 }
  return unsafeBitCast(sym, to: Preflight.self)("kTCCServiceAudioCapture" as CFString, nil)
}

func requestAudioCapture() {
  typealias Request = @convention(c) (CFString, CFDictionary?, @escaping @convention(block) (Bool) -> Void) -> Void
  guard let h = tcc, let sym = dlsym(h, "TCCAccessRequest") else { return }
  let done = DispatchSemaphore(value: 0)
  unsafeBitCast(sym, to: Request.self)("kTCCServiceAudioCapture" as CFString, nil) { _ in done.signal() }
  _ = done.wait(timeout: .now() + 120)
}

// MARK: - Accessibility Call Watcher

let axKeys = [
  kAXRoleAttribute,
  kAXSubroleAttribute,
  kAXDescriptionAttribute,
  kAXTitleAttribute,
  kAXValueAttribute,
  kAXIdentifierAttribute,
  "AXDOMClassList",
  kAXChildrenAttribute,
  kAXSizeAttribute,
] as [String]

let chromium: Set<String> = [
  "com.google.Chrome",
  "company.thebrowser.Browser",
  "com.brave.Browser",
  "com.microsoft.edgemac",
  "com.microsoft.teams",
  "com.microsoft.teams2",
]
var askedTree = Set<pid_t>()

func axAttr(_ e: AXUIElement, _ name: String) -> AnyObject? {
  var v: AnyObject?
  return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}

func axText(_ v: AnyObject?) -> String? {
  guard let s = v as? String, !s.isEmpty else { return nil }
  return s.count > 300 ? String(s.prefix(300)) : s
}

func axCopy(_ e: AXUIElement, depth: Int, maxDepth: Int, budget: inout Int, zoom: Bool) -> [String: Any] {
  budget -= 1
  var raw: CFArray?
  AXUIElementCopyMultipleAttributeValues(e, axKeys as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &raw)
  let vals = (raw as? [AnyObject]) ?? []

  func at(_ i: Int) -> AnyObject? {
    guard i < vals.count else { return nil }
    let v = vals[i]
    if CFGetTypeID(v) == AXValueGetTypeID() && AXValueGetType(v as! AXValue) == .axError { return nil }
    return v
  }

  var n: [String: Any] = [:]
  let role = axText(at(0)) ?? ""
  n["r"] = role
  if let x = axText(at(1)) { n["s"] = x }
  if let x = axText(at(2)) { n["d"] = x }
  if let x = axText(at(3)) { n["t"] = x }
  if role != "AXTextField" && role != "AXTextArea", let x = axText(at(4)) { n["v"] = x }
  if let x = axText(at(5)) { n["i"] = x }
  if let c = at(6) as? [String], !c.isEmpty { n["c"] = Array(c.prefix(20)) }
  if role == "AXTabGroup", let size = at(8), CFGetTypeID(size) == AXValueGetTypeID() {
    var sz = CGSize.zero
    if AXValueGetValue(size as! AXValue, .cgSize, &sz) {
      n["w"] = Int(sz.width)
      n["h"] = Int(sz.height)
    }
  }
  if zoom && role == "AXTabGroup", let d = n["d"] as? String, d.contains(",") { return n }
  guard depth < maxDepth, let kids = at(7) as? [AXUIElement], !kids.isEmpty else { return n }
  var children: [[String: Any]] = []
  for k in kids {
    if budget <= 0 { break }
    children.append(axCopy(k, depth: depth + 1, maxDepth: maxDepth, budget: &budget, zoom: zoom))
  }
  n["k"] = children
  return n
}

let callControls: Set<String> = [
  "leave", "leave call", "hang up", "end call", "mute mic", "unmute mic", "close participants pane",
]

func hasCallControl(_ w: AXUIElement, budget: Int = 1500) -> Bool {
  var left = budget
  var queue = [w]
  while !queue.isEmpty && left > 0 {
    let e = queue.removeFirst()
    left -= 1
    let role = axText(axAttr(e, kAXRoleAttribute)) ?? ""
    if role == "AXButton" || role == "AXMenuItem" || role == "AXCheckBox" {
      for key in [kAXDescriptionAttribute, kAXTitleAttribute] as [String] {
        if let s = axText(axAttr(e, key)) {
          let plain = s
            .replacingOccurrences(of: #"\s*\([^)]*\)\s*$"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
            .lowercased()
          if callControls.contains(plain) { return true }
        }
      }
    }
    queue.append(contentsOf: (axAttr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [])
  }
  return false
}

func callWindows(_ app: AXUIElement, _ id: String) -> [AXUIElement] {
  let all = (axAttr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? []
  if id == "us.zoom.xos" {
    return all.filter { w in
      let ident = axText(axAttr(w, kAXIdentifierAttribute)) ?? ""
      let title = axText(axAttr(w, kAXTitleAttribute)) ?? ""
      return ident.hasPrefix("zm.meeting") || title.hasPrefix("Zoom Meeting") || title.hasPrefix("Zoom Webinar") || title == "zoom floating video window"
    }
  }
  if id.hasPrefix("com.microsoft.teams") {
    return all.filter { hasCallControl($0) }
  }
  if id == "Cisco-Systems.Spark" || id == "com.cisco.webexmeetingsapp" {
    return all.filter { w in
      let ident = axText(axAttr(w, kAXIdentifierAttribute)) ?? ""
      return ident == "FloatingMediaWindow" || ident == "PopOutWindow"
    }
  }
  return all.filter { w in
    (axText(axAttr(w, kAXTitleAttribute)) ?? "").range(of: #"\bMeet\b"#, options: .regularExpression) != nil
  }
}

func watchCalls(every: Int, ids: [String]) {
  DispatchQueue.global().async {
    _ = FileHandle.standardInput.readDataToEndOfFile()
    exit(0)
  }
  while true {
    let started = Date()
    let t = Int(started.timeIntervalSince1970 * 1000)
    if !AXIsProcessTrusted() {
      out(["t": t, "error": "not-trusted"])
    } else {
      let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
      let running = ids
        .compactMap { NSRunningApplication.runningApplications(withBundleIdentifier: $0).first }
        .sorted { a, _ in a.processIdentifier == front }
      var found: (NSRunningApplication, AXUIElement, [AXUIElement])?
      for r in running {
        let app = AXUIElementCreateApplication(r.processIdentifier)
        AXUIElementSetMessagingTimeout(app, 0.3)
        let wins = callWindows(app, r.bundleIdentifier ?? "")
        if !wins.isEmpty {
          found = (r, app, wins)
          break
        }
      }
      if let (target, app, wins) = found, let id = target.bundleIdentifier {
        if chromium.contains(id) && !askedTree.contains(target.processIdentifier) {
          AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
          askedTree.insert(target.processIdentifier)
        }
        let zoom = id == "us.zoom.xos"
        var budget = zoom ? 1500 : 4000
        let windowsOut = wins.prefix(4).map { w -> [String: Any] in
          var o: [String: Any] = ["tree": axCopy(w, depth: 0, maxDepth: zoom ? 14 : 40, budget: &budget, zoom: zoom)]
          if let x = axText(axAttr(w, kAXTitleAttribute)) { o["title"] = x }
          if let x = axText(axAttr(w, kAXIdentifierAttribute)) { o["id"] = x }
          return o
        }
        out(["t": t, "app": id, "windows": windowsOut])
      } else {
        out(["t": t, "error": running.isEmpty ? "not-running" : "no-call-window"])
      }
    }
    let took = Date().timeIntervalSince(started)
    RunLoop.current.run(until: Date(timeIntervalSinceNow: max(Double(every) / 1000.0, took * 2.0)))
  }
}

let args = Array(CommandLine.arguments.dropFirst())
switch args.first {
case "permissions":
  out(["mic": micStatus(), "systemAudio": audioCapturePermission(), "accessibility": AXIsProcessTrusted()])
case "mic-auth":
  if micStatus() == "notDetermined" {
    let done = DispatchSemaphore(value: 0)
    AVCaptureDevice.requestAccess(for: .audio) { _ in done.signal() }
    _ = done.wait(timeout: .now() + 120)
  }
  out(["status": micStatus()])
case "audio-auth":
  if audioCapturePermission() == 2 { requestAudioCapture() }
  out(["status": audioCapturePermission()])
case "ax-auth":
  out(["trusted": AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)])
case "call-watch":
  guard args.count >= 3, let every = Int(args[1]) else { fail("call-watch MS BUNDLE_ID...") }
  watchCalls(every: max(150, every), ids: Array(args.dropFirst(2)))
default:
  fail("usage: sidekick-mac permissions | mic-auth | audio-auth | ax-auth | call-watch MS BUNDLE_ID...")
}
