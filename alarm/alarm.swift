// Full-screen-attention overlay for comms hub: flashes a banner + border on every display.
// Usage: alarm "<title>" "<body>" [seconds]   Click anywhere on the banner to dismiss + focus the hub.
import Cocoa
import CoreAudio
import CoreMediaIO

// In a call? Any mic or camera in use by any app = skip the overlay (normal notification still shows).
func anyMicInUse() -> Bool {
  var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr else { return false }
  var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
  guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids) == noErr else { return false }
  for id in ids {
    var inAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreamConfiguration, mScope: kAudioDevicePropertyScopeInput, mElement: kAudioObjectPropertyElementMain)
    var sz: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(id, &inAddr, 0, nil, &sz) == noErr, sz > 0 else { continue }
    let buf = UnsafeMutableRawPointer.allocate(byteCount: Int(sz), alignment: 16); defer { buf.deallocate() }
    guard AudioObjectGetPropertyData(id, &inAddr, 0, nil, &sz, buf) == noErr else { continue }
    let abl = UnsafeMutableAudioBufferListPointer(buf.assumingMemoryBound(to: AudioBufferList.self))
    if abl.reduce(0, { $0 + Int($1.mNumberChannels) }) == 0 { continue }
    var runAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var running: UInt32 = 0; var rs = UInt32(MemoryLayout<UInt32>.size)
    if AudioObjectGetPropertyData(id, &runAddr, 0, nil, &rs, &running) == noErr, running != 0 { return true }
  }
  return false
}
func anyCameraInUse() -> Bool {
  var addr = CMIOObjectPropertyAddress(mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyDevices), mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal), mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
  var size: UInt32 = 0, used: UInt32 = 0
  guard CMIOObjectGetPropertyDataSize(CMIOObjectID(kCMIOObjectSystemObject), &addr, 0, nil, &size) == noErr else { return false }
  var ids = [CMIODeviceID](repeating: 0, count: Int(size) / MemoryLayout<CMIODeviceID>.size)
  guard CMIOObjectGetPropertyData(CMIOObjectID(kCMIOObjectSystemObject), &addr, 0, nil, size, &used, &ids) == noErr else { return false }
  for id in ids {
    var r = CMIOObjectPropertyAddress(mSelector: CMIOObjectPropertySelector(kCMIODevicePropertyDeviceIsRunningSomewhere), mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeWildcard), mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementWildcard))
    var on: UInt32 = 0, u: UInt32 = 0
    if CMIOObjectGetPropertyData(id, &r, 0, nil, UInt32(MemoryLayout<UInt32>.size), &u, &on) == noErr, on != 0 { return true }
  }
  return false
}
if CommandLine.arguments.contains("--check") { print("mic:", anyMicInUse(), "cam:", anyCameraInUse()); exit(0) }
let args = CommandLine.arguments
// In a call: normal alerts skip entirely. Claude yes/no ("ask") still shows, but quiet + content-free.
let inCall = anyMicInUse() || anyCameraInUse()
if inCall && !(args.count > 7 && args[7] == "ask") { exit(0) }
let titleText = args.count > 1 ? args[1] : "New message"
let bodyText = inCall ? "Details hidden during your call: see the comms hub widget." : (args.count > 2 ? args[2] : "")
let secs = args.count > 3 ? Double(args[3]) ?? 7 : 7
let alarmId = args.count > 4 ? args[4] : ""
let sent = args.count > 5 && args[5] == "sent"
let subText = inCall ? "" : (args.count > 6 ? args[6] : "")
let askMode = args.count > 7 && args[7] == "ask"   // Claude yes/no: Yes + No buttons answer the real prompt  // where · when  // calm green confirmation: no border flash, no shake

func answer(_ a: String) {
  let id = alarmId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""
  URLSession.shared.dataTask(with: URL(string: "http://localhost:4777/api/claude/answer?id=\(id)&a=\(a)")!) { _, _, _ in
    DispatchQueue.main.async { NSApp.terminate(nil) }
  }.resume()
}
final class AnswerTarget: NSObject {
  @objc func yes() { answer("yes") }
  @objc func no() { answer("no") }
}
let answerTarget = AnswerTarget()

final class ClickView: NSView {
  override func mouseDown(with e: NSEvent) {
    // page runs the notification's own onclick (jumps to the exact message), then bring the browser forward
    let id = alarmId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""
    URLSession.shared.dataTask(with: URL(string: "http://localhost:4777/api/alarm-click?id=\(id)")!) { _, _, _ in
      DispatchQueue.main.async {
        let bundles = ["com.google.Chrome", "company.thebrowser.Browser", "com.apple.Safari"]
        if let app = NSWorkspace.shared.runningApplications.first(where: { bundles.contains($0.bundleIdentifier ?? "") }) {
          app.activate(options: [.activateAllWindows])
        }
        NSApp.terminate(nil)
      }
    }.resume()
  }
  override func acceptsFirstMouse(for e: NSEvent?) -> Bool { true }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
var windows: [NSWindow] = []
let accent = sent ? NSColor(calibratedRed: 0.2, green: 0.85, blue: 0.45, alpha: 1) : NSColor(calibratedRed: 1.0, green: 0.18, blue: 0.35, alpha: 1)

for screen in NSScreen.screens {
  let f = screen.frame
  // 1) flashing border frame around whole screen (click-through)
  if !sent && !inCall {
  let border = NSWindow(contentRect: f, styleMask: .borderless, backing: .buffered, defer: false, screen: screen)
  border.isOpaque = false; border.backgroundColor = .clear; border.ignoresMouseEvents = true
  border.level = .screenSaver; border.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
  let bv = NSView(frame: NSRect(origin: .zero, size: f.size)); bv.wantsLayer = true
  bv.layer!.borderColor = accent.cgColor; bv.layer!.borderWidth = 14
  border.contentView = bv
  let pulse = CABasicAnimation(keyPath: "opacity")
  pulse.fromValue = 1; pulse.toValue = 0.1; pulse.duration = 0.35; pulse.autoreverses = true; pulse.repeatCount = .infinity
  bv.layer!.add(pulse, forKey: "p")
  border.orderFrontRegardless(); windows.append(border)
  }

  // 2) big banner, top-centre
  let w = min(f.width * 0.7, 1100.0), h = (subText.isEmpty ? 170.0 : 210.0) + (askMode ? 90.0 : 0)
  let r = NSRect(x: f.midX - w / 2, y: f.maxY - h - 60, width: w, height: h)
  let ban = NSWindow(contentRect: r, styleMask: .borderless, backing: .buffered, defer: false, screen: screen)
  ban.isOpaque = false; ban.backgroundColor = .clear; ban.hasShadow = true
  if inCall { ban.sharingType = .none }  // best effort: keep it out of screen share
  ban.level = .screenSaver; ban.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
  let cv = ClickView(frame: NSRect(origin: .zero, size: r.size)); cv.wantsLayer = true
  cv.layer!.backgroundColor = NSColor(calibratedWhite: 0.07, alpha: 0.96).cgColor
  cv.layer!.cornerRadius = 22; cv.layer!.borderColor = accent.cgColor; cv.layer!.borderWidth = 5
  let t = NSTextField(labelWithString: titleText)
  t.font = .systemFont(ofSize: 44, weight: .heavy); t.textColor = accent
  t.lineBreakMode = .byTruncatingTail; t.frame = NSRect(x: 32, y: h - 82, width: w - 64, height: 56)
  let b = NSTextField(wrappingLabelWithString: bodyText)
  b.font = .systemFont(ofSize: 24, weight: .medium); b.textColor = .white; b.maximumNumberOfLines = 2
  b.frame = NSRect(x: 32, y: askMode ? 104 : 14, width: w - 64, height: 72)
  if askMode {
    b.font = .monospacedSystemFont(ofSize: 20, weight: .regular); b.maximumNumberOfLines = 3
    b.frame = NSRect(x: 32, y: 96, width: w - 64, height: 84)
    for (i, (label, sel, col)) in [("Yes", #selector(AnswerTarget.yes), NSColor(calibratedRed: 0.2, green: 0.75, blue: 0.4, alpha: 1)),
                                   ("No", #selector(AnswerTarget.no), NSColor(calibratedRed: 0.85, green: 0.2, blue: 0.3, alpha: 1))].enumerated() {
      let btn = NSButton(title: label, target: answerTarget, action: sel)
      btn.isBordered = false; btn.wantsLayer = true
      btn.layer!.backgroundColor = col.cgColor; btn.layer!.cornerRadius = 14
      btn.attributedTitle = NSAttributedString(string: label, attributes: [.foregroundColor: NSColor.white, .font: NSFont.systemFont(ofSize: 30, weight: .bold)])
      btn.frame = NSRect(x: 32 + CGFloat(i) * 236, y: 18, width: 220, height: 64)
      cv.addSubview(btn)
    }
  }
  let st = NSTextField(labelWithString: subText)
  st.font = .systemFont(ofSize: 22, weight: .semibold); st.textColor = NSColor(white: 0.72, alpha: 1)
  st.lineBreakMode = .byTruncatingTail; st.frame = NSRect(x: 32, y: h - 118, width: w - 64, height: 30)
  cv.addSubview(t); cv.addSubview(st); cv.addSubview(b); ban.contentView = cv
  let shake = CAKeyframeAnimation(keyPath: "transform.translation.x")
  shake.values = [0, -30, 30, -22, 22, -12, 12, 0]; shake.duration = 0.6; shake.repeatCount = 3
  if !sent && !inCall { cv.layer!.add(shake, forKey: "s") }
  ban.orderFrontRegardless(); windows.append(ban)
}

// Two sound signatures so the ear knows before the eyes do:
//  Claude ask  = quick bright "coin" triplet (Tink-Tink-Ping): Claude waiting on a yes/no, no context switch
//  comms alert = Glass + Hero fanfare: a person wants you, may need a context switch
func play(_ name: String, after: Double, vol: Float = 1) {
  DispatchQueue.main.asyncAfter(deadline: .now() + after) { if let s = NSSound(named: name)?.copy() as? NSSound { s.volume = vol; s.play() } }
}
if inCall { } else if sent { NSSound(named: "Pop")?.play() } else if askMode {
  play("Tink", after: 0); play("Tink", after: 0.09); play("Ping", after: 0.18, vol: 0.8)
} else {
  NSSound(named: "Glass")?.play()
  DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { NSSound(named: "Hero")?.play() }
}
DispatchQueue.main.asyncAfter(deadline: .now() + secs) { NSApp.terminate(nil) }
app.run()
