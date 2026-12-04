// Floating "unacknowledged messages" widget for the comms hub.
// Polls http://localhost:4777/api/unacked every 15 s. Click header to collapse/expand; click a row to open it in the hub tab.
// Drag anywhere to move. Build: ./widget/build.sh  Run: widget/widget  (HUB_URL env overrides http://localhost:4777)
import Cocoa

let HUB = ProcessInfo.processInfo.environment["HUB_URL"] ?? "http://localhost:4777"
let HUB_DIR = ProcessInfo.processInfo.environment["HUB_DIR"] ?? (CommandLine.arguments[0] as NSString).deletingLastPathComponent + "/.."

struct Ack: Codable { let src: String; let id: String?; let ids: [String]? }
struct Item: Decodable { let src: String; let ts: Double; let title: String; let text: String; let link: String; let ack: Ack?; let slack: SlackRef?; let who: String?; let `where`: String?
  let score: Int?; let why: String?; let pin: String?; let pinned: Bool? }
struct SlackRef: Decodable { let c: String; let ts: String }
struct Resp: Decodable { let items: [Item]; let channels: [Item]?; let ranking: Bool?; let rankedAt: Double?; let rankError: String?; let sorting: Bool?; let sortError: String? }

let W: CGFloat = 440, rowH: CGFloat = 48, headH: CGFloat = 34, secH: CGFloat = 30, maxRows = 10, maxCh = 8
let colors: [String: NSColor] = ["slack": .systemPurple, "mail": .systemBlue, "teams": .systemIndigo, "claude": NSColor(calibratedRed: 0.85, green: 0.47, blue: 0.34, alpha: 1), "followup": .systemOrange]
let glyph: [String: String] = ["slack": "◆", "mail": "✉", "teams": "▣", "claude": "?", "followup": "⏳"]

// "10:42 · 4m" today, "Tue 14:03" this week, else "3 Dec"
func age(_ ms: Double) -> String {
  let d = Date(timeIntervalSince1970: ms / 1000), m = Int(-d.timeIntervalSinceNow / 60)
  let f = DateFormatter()
  if Calendar.current.isDateInToday(d) { f.dateFormat = "HH:mm"; return f.string(from: d) + " · " + (m < 1 ? "now" : m < 60 ? "\(m)m" : "\(m / 60)h") }
  f.dateFormat = m < 7 * 1440 ? "EEE HH:mm" : "d MMM"; return f.string(from: d)
}

func openInHub(_ hash: String) {
  // tell the hub tabs to jump (no auto-read), then bring the first hub tab forward
  var q = URLComponents(string: HUB + "/api/goto")!
  q.queryItems = [URLQueryItem(name: "h", value: hash)]
  URLSession.shared.dataTask(with: q.url!).resume()
  let script = """
  tell application "Google Chrome"
    repeat with w in windows
      set i to 0
      repeat with t in tabs of w
        set i to i + 1
        if URL of t contains "\(HUB.replacingOccurrences(of: "http://", with: ""))" then
          set active tab index of w to i
          set index of w to 1
          activate
          return "ok"
        end if
      end repeat
    end repeat
    open location "\(HUB)/\(hash)"
    activate
  end tell
  """
  DispatchQueue.global().async {
    var err: NSDictionary?
    NSAppleScript(source: script)?.executeAndReturnError(&err)
    if let err { NSLog("openInHub applescript: \(err)"); DispatchQueue.main.async { NSWorkspace.shared.open(URL(string: HUB + "/" + hash)!) } }
  }
}

// chime: two rising notes, soft
func chime() {
  if let a = NSSound(named: "Glass") { a.volume = 0.5; a.play() }
  DispatchQueue.main.asyncAfter(deadline: .now() + 0.09) { if let b = NSSound(named: "Purr") { b.volume = 0.6; b.play() } }
}

func postAck(_ a: Ack) {
  var r = URLRequest(url: URL(string: HUB + "/api/ack")!)
  r.httpMethod = "POST"; r.setValue("application/json", forHTTPHeaderField: "content-type")
  r.httpBody = try? JSONEncoder().encode(a)
  URLSession.shared.dataTask(with: r) { _, _, _ in DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { refresh() } }.resume()
}

func post(_ path: String, _ body: [String: Any]) {
  var r = URLRequest(url: URL(string: HUB + path)!)
  r.httpMethod = "POST"; r.setValue("application/json", forHTTPHeaderField: "content-type")
  r.httpBody = try? JSONSerialization.data(withJSONObject: body)
  URLSession.shared.dataTask(with: r) { _, _, _ in DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { refresh() } }.resume()
}
// dispute a channel score: ask what's wrong, send it as a standing correction, re-score that channel
func dispute(_ it: Item) {
  guard let id = it.pin, let sc = it.score else { return }
  NSApp.activate(ignoringOtherApps: true)
  let a = NSAlert(); a.messageText = "Dispute \(it.`where` ?? id): scored \(sc)"
  a.informativeText = "Claude said: \(it.why ?? "")\n\nWhat's wrong? This is kept and used in every future ranking."
  let f = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 60)); f.placeholderString = "e.g. I own the Auth0 work now, anything here matters"
  f.cell?.wraps = true; f.cell?.isScrollable = false; a.accessoryView = f
  a.addButton(withTitle: "Re-score"); a.addButton(withTitle: "Cancel")
  a.window.initialFirstResponder = f
  guard a.runModal() == .alertFirstButtonReturn, !f.stringValue.trimmingCharacters(in: .whitespaces).isEmpty else { return }
  ranking = true; render()
  post("/api/unacked/dispute", ["id": id, "note": f.stringValue])
}

func scoreColor(_ s: Int) -> NSColor { s >= 70 ? .systemOrange : s >= 30 ? .systemYellow : NSColor(white: 0.5, alpha: 1) }

// ✦ button: hand the item to Claude Code with a cross-source research brief
func openWithClaude(_ link: String) {
  let ask = """
  Address the topic in this notification. First gather context from everywhere with the comms-hub CLI (node \(HUB_DIR)/hub.mjs): \
  pick 2-4 key terms (people, ticket keys, systems, customer names) from the message, then search recent Slack (slack + slack-read on related convos), \
  mail (mail me <term>, plus any shared mailbox), Teams, Jira (jira with JQL text ~ term), calendar (cal 7) and files <term>. \
  Also check my memory notes and repos for related project state. Then give me: a short summary of what is being asked and the history across sources \
  (cite where each fact came from), what's already been done, what's still open, and draft replies or ticket updates for my approval. Send nothing.
  """
  var r = URLRequest(url: URL(string: HUB + "/api/claude")!)
  r.httpMethod = "POST"; r.setValue("application/json", forHTTPHeaderField: "content-type")
  r.httpBody = try? JSONSerialization.data(withJSONObject: ["url": HUB + "/" + link, "ask": ask])
  URLSession.shared.dataTask(with: r).resume()
}

// ✎ button: hand the item to Claude Code in VS Code to draft a reply in my voice (nothing is sent)
func draftWithClaude(_ link: String, followup: Bool) {
  let ask = """
  Draft a reply to the selected message (>>> marks it) for me to send. Read the whole conversation/thread first with the comms-hub CLI \
  (node \(HUB_DIR)/hub.mjs link '<the link>'), and if the message references a PR, ticket or doc, look at it (gh, jira-read) so the reply is accurate. \
  \(followup ? "I already sent a holding reply (\"reviewing\", \"on it\" etc.); the draft should deliver the actual answer or status. " : "")\
  Write it in my voice: short, plain, no AI attribution, no compliments, no em dashes. Show the exact text and target, marked NOT SENT YET, \
  then wait. Send only after I say yes, using hub.mjs post /api/send with --yes (thread_ts when it is a thread).
  """
  var r = URLRequest(url: URL(string: HUB + "/api/claude")!)
  r.httpMethod = "POST"; r.setValue("application/json", forHTTPHeaderField: "content-type")
  r.httpBody = try? JSONSerialization.data(withJSONObject: ["url": HUB + "/" + link, "ask": ask])
  URLSession.shared.dataTask(with: r).resume()
}

final class ClaudeButton: NSView {
  var onClick: (() -> Void)?
  let label = NSTextField(labelWithString: "✦")
  override init(frame: NSRect) {
    super.init(frame: frame); wantsLayer = true; layer!.cornerRadius = frame.height / 2
    label.font = .systemFont(ofSize: 15, weight: .bold); label.textColor = NSColor(white: 1, alpha: 0.4)
    label.alignment = .center; label.frame = NSRect(x: 0, y: 4, width: frame.width, height: 20); addSubview(label)
    toolTip = "Open with Claude: gather context from all sources"
    addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways], owner: self))
  }
  required init?(coder: NSCoder) { fatalError() }
  let claude = NSColor(calibratedRed: 0.85, green: 0.47, blue: 0.34, alpha: 1)
  override func mouseEntered(with e: NSEvent) { label.textColor = claude; layer!.backgroundColor = claude.withAlphaComponent(0.15).cgColor }
  override func mouseExited(with e: NSEvent) { label.textColor = NSColor(white: 1, alpha: 0.4); layer!.backgroundColor = nil }
  override func mouseDown(with e: NSEvent) {}
  override func acceptsFirstMouse(for e: NSEvent?) -> Bool { true }
  override func mouseUp(with e: NSEvent) {
    let spin = CABasicAnimation(keyPath: "transform.rotation.z"); spin.fromValue = 0; spin.toValue = -Double.pi * 2; spin.duration = 0.5
    label.wantsLayer = true; label.layer!.anchorPoint = CGPoint(x: 0.5, y: 0.5); label.layer!.position = CGPoint(x: label.frame.midX, y: label.frame.midY)
    label.layer!.add(spin, forKey: "s")
    if let s = NSSound(named: "Pop") { s.volume = 0.5; s.play() }
    onClick?()
  }
}

final class AckButton: NSView {
  var onAck: (() -> Void)?
  let ring = CAShapeLayer(), tick = CAShapeLayer()
  override init(frame: NSRect) {
    super.init(frame: frame); wantsLayer = true
    let c = NSRect(x: 3, y: 3, width: frame.width - 6, height: frame.height - 6)
    ring.path = CGPath(ellipseIn: c, transform: nil); ring.fillColor = NSColor.clear.cgColor
    ring.strokeColor = NSColor(white: 1, alpha: 0.35).cgColor; ring.lineWidth = 1.6
    let p = CGMutablePath(); let w = frame.width
    p.move(to: CGPoint(x: w * 0.30, y: w * 0.50)); p.addLine(to: CGPoint(x: w * 0.44, y: w * 0.36)); p.addLine(to: CGPoint(x: w * 0.70, y: w * 0.64))
    tick.path = p; tick.fillColor = nil; tick.strokeColor = NSColor(white: 1, alpha: 0.35).cgColor
    tick.lineWidth = 2; tick.lineCap = .round; tick.lineJoin = .round
    layer!.addSublayer(ring); layer!.addSublayer(tick)
    addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways], owner: self))
  }
  required init?(coder: NSCoder) { fatalError() }
  override func mouseEntered(with e: NSEvent) { ring.strokeColor = NSColor.systemGreen.cgColor; tick.strokeColor = NSColor.systemGreen.cgColor }
  override func mouseExited(with e: NSEvent) { ring.strokeColor = NSColor(white: 1, alpha: 0.35).cgColor; tick.strokeColor = NSColor(white: 1, alpha: 0.35).cgColor }
  var fired = false
  override func acceptsFirstMouse(for e: NSEvent?) -> Bool { true }
  override func mouseUp(with e: NSEvent) {}
  // act on press, not release: a refresh redraw between press and release used to swallow the click
  override func mouseDown(with e: NSEvent) {
    if fired { return }; fired = true
    // fill green, redraw the tick, pop, burst
    ring.fillColor = NSColor.systemGreen.cgColor; ring.strokeColor = NSColor.systemGreen.cgColor; tick.strokeColor = NSColor.white.cgColor
    let draw = CABasicAnimation(keyPath: "strokeEnd"); draw.fromValue = 0; draw.toValue = 1; draw.duration = 0.22
    tick.add(draw, forKey: "d")
    let pop = CAKeyframeAnimation(keyPath: "transform.scale"); pop.values = [1, 1.45, 0.9, 1.1, 1]; pop.duration = 0.35
    layer!.anchorPoint = CGPoint(x: 0.5, y: 0.5); layer!.position = CGPoint(x: frame.midX, y: frame.midY)
    layer!.add(pop, forKey: "p")
    burst(); chime(); onAck?()
  }
  func burst() {
    let em = CAEmitterLayer(); em.emitterPosition = CGPoint(x: bounds.midX, y: bounds.midY); em.emitterShape = .point
    let c = CAEmitterCell(); c.birthRate = 160; c.lifetime = 0.6; c.velocity = 70; c.velocityRange = 30
    c.emissionRange = .pi * 2; c.scale = 0.5; c.scaleSpeed = -0.6; c.alphaSpeed = -1.6
    let img = NSImage(size: NSSize(width: 8, height: 8), flipped: false) { r in NSColor.white.setFill(); NSBezierPath(ovalIn: r).fill(); return true }
    c.contents = img.cgImage(forProposedRect: nil, context: nil, hints: nil)
    c.color = NSColor.systemGreen.cgColor; c.greenRange = 0.3; c.redRange = 0.3
    em.emitterCells = [c]; superview?.layer?.addSublayer(em)
    em.frame = frame
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { em.birthRate = 0 }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { em.removeFromSuperlayer() }
  }
}

// also open the message in the Slack desktop app (permalink handed straight to Slack.app)
func openInSlack(_ r: SlackRef) {
  var q = URLComponents(string: HUB + "/api/permalink")!
  q.queryItems = [URLQueryItem(name: "c", value: r.c), URLQueryItem(name: "ts", value: r.ts)]
  URLSession.shared.dataTask(with: q.url!) { d, _, _ in
    guard let d, let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any], let u = (o["app"] as? String) ?? (o["url"] as? String), let url = URL(string: u) else { return }
    DispatchQueue.main.async {
      NSWorkspace.shared.open(url)  // slack:// goes to Slack.app
    }
  }.resume()
}

final class Row: NSView {
  let link: String
  let slack: SlackRef?
  init(_ it: Item, y: CGFloat) {
    link = it.link; slack = it.slack
    super.init(frame: NSRect(x: 0, y: y, width: W, height: rowH))
    let g = NSTextField(labelWithString: glyph[it.src] ?? "•"); g.textColor = colors[it.src] ?? .white
    g.font = .systemFont(ofSize: 15, weight: .bold); g.frame = NSRect(x: 12, y: 14, width: 20, height: 20)
    let line = NSMutableAttributedString(string: it.who ?? it.title, attributes: [.font: NSFont.systemFont(ofSize: 13, weight: .semibold), .foregroundColor: NSColor.white])
    if let w = it.`where` { line.append(NSAttributedString(string: "  " + w, attributes: [.font: NSFont.systemFont(ofSize: 12), .foregroundColor: NSColor(white: 0.55, alpha: 1)])) }
    let t = NSTextField(labelWithAttributedString: line)
    t.lineBreakMode = .byTruncatingTail; t.frame = NSRect(x: 34, y: 25, width: W - 196, height: 17)
    let a = NSTextField(labelWithString: age(it.ts)); a.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
    a.textColor = .secondaryLabelColor; a.alignment = .right; a.frame = NSRect(x: W - 160, y: 26, width: 52, height: 15)
    let b = NSTextField(labelWithString: it.text)
    if let sc = it.score {
      let s = NSMutableAttributedString(string: "\(sc)  ", attributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .bold), .foregroundColor: scoreColor(sc)])
      s.append(NSAttributedString(string: it.why ?? it.text, attributes: [.font: NSFont.systemFont(ofSize: 12), .foregroundColor: NSColor(white: 0.75, alpha: 1)]))
      b.attributedStringValue = s; b.toolTip = it.text
    }
    if it.score != nil {
      let d = TextBtn("⚑", color: .systemYellow, tip: "Dispute this score: tell Claude what it got wrong", x: W - 76)
      d.frame.origin.y = 12; d.onClick = { dispute(it) }; addSubview(d)
    }
    b.font = .systemFont(ofSize: 12); b.textColor = NSColor(white: 0.75, alpha: 1)
    b.lineBreakMode = .byTruncatingTail; b.isEditable = false; b.frame = NSRect(x: 34, y: 6, width: W - 144, height: 16)
    [g, t, a, b].forEach(addSubview)
    wantsLayer = true
    let cb = ClaudeButton(frame: NSRect(x: W - 72, y: 9, width: 28, height: 28))
    if it.src == "claude", let ack = it.ack {
      // Claude yes/no row: tick = Yes, this button = No
      cb.label.stringValue = "✕"; cb.toolTip = "No: deny this Claude action"
      cb.onClick = { [weak self] in self?.dismiss(Ack(src: "claude-no", id: ack.id, ids: nil)) }
      layer?.backgroundColor = colors["claude"]!.withAlphaComponent(0.12).cgColor
    } else if let pid = it.pin {
      // untagged channel: pin / unpin instead of Claude
      cb.label.stringValue = it.pinned == true ? "⊗" : "📌"; cb.label.font = .systemFont(ofSize: 13)
      cb.toolTip = it.pinned == true ? "Unpin: back to the channels section" : "Pin: keep in the main list until read"
      let on = it.pinned != true
      cb.onClick = { post("/api/pin", ["id": pid, "on": on]) }
    } else { cb.onClick = { [link] in openWithClaude(link) } }
    addSubview(cb)
    if it.src != "claude" && it.pin == nil {
      let db = ClaudeButton(frame: NSRect(x: W - 104, y: 9, width: 28, height: 28))
      db.label.stringValue = "✎"; db.label.font = .systemFont(ofSize: 14); db.toolTip = "Draft a reply in VS Code (Claude, nothing sent)"
      let fu = it.src == "followup"
      db.onClick = { [link] in draftWithClaude(link, followup: fu) }
      addSubview(db)
    }
    if let ack = it.ack {
      let btn = AckButton(frame: NSRect(x: W - 40, y: 9, width: 28, height: 28))
      btn.onAck = { [weak self] in self?.dismiss(ack) }
      addSubview(btn)
    }
    addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways], owner: self))
  }
  required init?(coder: NSCoder) { fatalError() }
  override func acceptsFirstMouse(for e: NSEvent?) -> Bool { true }
  override func mouseEntered(with e: NSEvent) { layer?.backgroundColor = NSColor(white: 1, alpha: 0.08).cgColor }
  override func mouseExited(with e: NSEvent) { layer?.backgroundColor = nil }
  func dismiss(_ ack: Ack) {
    acked[link] = Date(); postAck(ack)  // server first; the animation is cosmetic
    animating += 1
    // green wash, then slide right + fade, then drop the row and post the ack
    layer?.backgroundColor = NSColor.systemGreen.withAlphaComponent(0.22).cgColor
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.32) {
      NSAnimationContext.runAnimationGroup({ c in
        c.duration = 0.28; c.timingFunction = CAMediaTimingFunction(name: .easeIn)
        self.animator().alphaValue = 0
        self.animator().setFrameOrigin(NSPoint(x: self.frame.minX + 60, y: self.frame.minY))
      }, completionHandler: {
        animating -= 1
        items.removeAll { $0.link == self.link }; channels.removeAll { $0.link == self.link }; render()
      })
    }
  }
  override func mouseUp(with e: NSEvent) {
    if link.hasPrefix("#claude/") { NSWorkspace.shared.launchApplication("Visual Studio Code"); return }
    openInHub(link); if let slack { openInSlack(slack) }; DispatchQueue.main.asyncAfter(deadline: .now() + 2) { refresh() } }
}

// header for the untagged-channels section: label toggles; small text buttons on the right
final class TextBtn: NSView {
  let label: NSTextField; var onClick: (() -> Void)?; let color: NSColor
  init(_ t: String, color: NSColor, tip: String, x: CGFloat) {
    label = NSTextField(labelWithString: t); self.color = color
    label.font = .systemFont(ofSize: 11, weight: .semibold); label.textColor = color.withAlphaComponent(0.75); label.sizeToFit()
    let w = label.frame.width + 14
    super.init(frame: NSRect(x: x - w, y: 4, width: w, height: 22)); wantsLayer = true; layer!.cornerRadius = 11
    label.frame = NSRect(x: 7, y: 3, width: w - 14, height: 16); addSubview(label); toolTip = tip
    addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways], owner: self))
  }
  required init?(coder: NSCoder) { fatalError() }
  override func mouseEntered(with e: NSEvent) { label.textColor = color; layer!.backgroundColor = color.withAlphaComponent(0.15).cgColor }
  override func mouseExited(with e: NSEvent) { label.textColor = color.withAlphaComponent(0.75); layer!.backgroundColor = nil }
  override func acceptsFirstMouse(for e: NSEvent?) -> Bool { true }
  override func mouseDown(with e: NSEvent) { onClick?(); onClick = nil }
}
final class SectionBar: NSView {
  init(y: CGFloat) {
    super.init(frame: NSRect(x: 0, y: y, width: W, height: secH)); wantsLayer = true
    layer!.backgroundColor = NSColor(white: 1, alpha: 0.04).cgColor
    let n = channels.count
    let l = NSTextField(labelWithString: "◇ \(n) untagged channel\(n == 1 ? "" : "s")\(chCollapsed ? "  ▸" : "  ▾")")
    l.font = .systemFont(ofSize: 12, weight: .semibold); l.textColor = NSColor(white: 0.7, alpha: 1); l.frame = NSRect(x: 12, y: 7, width: 200, height: 16); addSubview(l)
    var x = W - 10
    let claude = NSColor(calibratedRed: 0.85, green: 0.47, blue: 0.34, alpha: 1)
    let rank = TextBtn(ranking ? "✦ ranking…" : "✦ rank", color: claude, tip: rankError.isEmpty ? "Ask Claude which channels relate to your current work" : "last rank failed: " + rankError, x: x)
    if !ranking { rank.onClick = { ranking = true; render(); post("/api/unacked/rank", [:]) } }
    addSubview(rank); x = rank.frame.minX - 4
    let likely = channels.filter { ($0.score ?? -1) >= 70 }.compactMap { $0.pin }
    let unlikely = channels.filter { $0.score != nil && $0.score! < 30 }.compactMap { $0.pin }
    if !unlikely.isEmpty {
      let d = TextBtn("✓ dismiss \(unlikely.count)", color: .systemGreen, tip: "Mark the \(unlikely.count) channels scored under 30 as read", x: x)
      d.onClick = { post("/api/unacked/dismiss", ["ids": unlikely]) }; addSubview(d); x = d.frame.minX - 4
    }
    if !likely.isEmpty {
      let p = TextBtn("📌 pin \(likely.count)", color: .systemOrange, tip: "Pin the \(likely.count) channels scored 70+ into the main list", x: x)
      p.onClick = { post("/api/pin", ["ids": likely, "on": true]) }; addSubview(p)
    }
  }
  required init?(coder: NSCoder) { fatalError() }
  override func acceptsFirstMouse(for e: NSEvent?) -> Bool { true }
  override func mouseUp(with e: NSEvent) { chCollapsed.toggle(); render() }
}

final class Header: NSView {
  let label = NSTextField(labelWithString: "")
  override init(frame: NSRect) {
    super.init(frame: frame)
    label.font = .systemFont(ofSize: 13, weight: .bold); label.textColor = .white
    label.frame = NSRect(x: 12, y: 8, width: W - 24, height: 18); addSubview(label)
  }
  required init?(coder: NSCoder) { fatalError() }
  override func mouseUp(with e: NSEvent) { if e.clickCount == 1 { collapsed.toggle(); render() } }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: W, height: headH), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
panel.isOpaque = false; panel.backgroundColor = .clear; panel.hasShadow = true
panel.level = .floating; panel.isMovableByWindowBackground = true; panel.hidesOnDeactivate = false
panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
panel.setFrameAutosaveName("commshub-widget") // remember where it was dragged to
let root = NSView(); root.wantsLayer = true
root.layer!.backgroundColor = NSColor(white: 0.08, alpha: 0.94).cgColor; root.layer!.cornerRadius = 12
root.layer!.borderWidth = 1; root.layer!.borderColor = NSColor(white: 1, alpha: 0.12).cgColor
panel.contentView = root
let header = Header(frame: .zero)

var items: [Item] = []
var collapsed = UserDefaults.standard.bool(forKey: "collapsed")
var offline = false
var channels: [Item] = []
var acked: [String: Date] = [:]  // ticked locally; hidden until the server agrees (max 20 s)
var animating = 0, renderQueued = false
var chCollapsed = UserDefaults.standard.bool(forKey: "chCollapsed")
var ranking = false, rankError = ""
var sorting = false, sortError = ""

func render() {
  // never rebuild the rows under a pressed mouse or mid-dismiss: that is what ate clicks
  if NSEvent.pressedMouseButtons != 0 || animating > 0 {
    if !renderQueued { renderQueued = true; DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { renderQueued = false; render() } }
    return
  }
  UserDefaults.standard.set(collapsed, forKey: "collapsed")
  UserDefaults.standard.set(chCollapsed, forKey: "chCollapsed")
  let shown = collapsed ? [] : Array(items.prefix(maxRows))
  let hasSec = !collapsed && !channels.isEmpty
  let chShown = hasSec && !chCollapsed ? Array(channels.prefix(maxCh)) : []
  let h = headH + CGFloat(shown.count + chShown.count) * rowH + (hasSec ? secH : 0) + (shown.isEmpty && !hasSec ? 0 : 6)
  // keep the panel's top-left corner fixed while it grows/shrinks
  let old = panel.frame
  let top = old.height > 0 && old.origin != .zero ? old.maxY : (NSScreen.main!.visibleFrame.maxY - 12)
  let x = old.origin != .zero ? old.minX : NSScreen.main!.visibleFrame.maxX - W - 12
  panel.setFrame(NSRect(x: x, y: top - h, width: W, height: h), display: true)
  root.subviews.forEach { $0.removeFromSuperview() }
  header.frame = NSRect(x: 0, y: h - headH, width: W, height: headH); root.addSubview(header)
  let n = items.count
  header.label.stringValue = offline ? "○ comms hub offline" : n == 0 ? "✓ all caught up" : "● \(n) unacknowledged\(collapsed ? "  ▸" : "  ▾")" + (n > maxRows && !collapsed ? "   (top \(maxRows))" : "")
  header.label.textColor = offline ? .secondaryLabelColor : n == 0 ? .systemGreen : NSColor(calibratedRed: 1, green: 0.35, blue: 0.45, alpha: 1)
  header.subviews.filter { $0 is TextBtn }.forEach { $0.removeFromSuperview() }
  let triage = items.filter { $0.src != "claude" }
  if !offline && !triage.isEmpty {
    // ✦ sort: Claude scores each item for "needs my action"; ✓ dismiss marks the ones under 30 read
    var bx = W - 10
    let claudeC = NSColor(calibratedRed: 0.85, green: 0.47, blue: 0.34, alpha: 1)
    let sb = TextBtn(sorting ? "✦ sorting…" : "✦ sort", color: claudeC, tip: sortError.isEmpty ? "Ask Claude which items need your action; low scores can be dismissed" : "last sort failed: " + sortError, x: bx)
    if !sorting { sb.onClick = { sorting = true; render(); post("/api/unacked/sort", [:]) } }
    header.addSubview(sb); bx = sb.frame.minX - 4
    let low = triage.filter { $0.score != nil && $0.score! < 30 }
    if !low.isEmpty {
      let d = TextBtn("✓ dismiss \(low.count)", color: .systemGreen, tip: "Mark the \(low.count) items scored under 30 as read:\n" + low.map { "• \($0.who ?? $0.title): \($0.why ?? "")" }.joined(separator: "\n"), x: bx)
      d.onClick = { low.compactMap { $0.ack }.forEach(postAck) }
      header.addSubview(d); bx = d.frame.minX - 4
    }
    header.label.frame.size.width = bx - 12
  } else { header.label.frame.size.width = W - 24 }
  for (i, it) in shown.enumerated() { root.addSubview(Row(it, y: h - headH - CGFloat(i + 1) * rowH)) }
  if hasSec {
    let top = h - headH - CGFloat(shown.count) * rowH
    root.addSubview(SectionBar(y: top - secH))
    for (i, it) in chShown.enumerated() { root.addSubview(Row(it, y: top - secH - CGFloat(i + 1) * rowH)) }
  }
}

func refresh() {
  URLSession.shared.dataTask(with: URL(string: HUB + "/api/unacked")!) { d, _, _ in
    let r = d.flatMap { try? JSONDecoder().decode(Resp.self, from: $0) }
    DispatchQueue.main.async { offline = r == nil; if let r {
        acked = acked.filter { -$0.value.timeIntervalSinceNow < 20 }
        items = r.items.filter { acked[$0.link] == nil }; channels = (r.channels ?? []).filter { acked[$0.link] == nil }; ranking = r.ranking ?? false; rankError = r.rankError ?? ""; sorting = r.sorting ?? false; sortError = r.sortError ?? "" }; render() }
  }.resume()
}

final class Live: NSObject, URLSessionDataDelegate {
  var pending = false
  func start() {
    let s = URLSession(configuration: .default, delegate: self, delegateQueue: .main)
    var r = URLRequest(url: URL(string: HUB + "/events")!); r.timeoutInterval = 3600
    s.dataTask(with: r).resume()
  }
  func urlSession(_ s: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    let txt = String(decoding: data, as: UTF8.self)
    if txt.contains("\"type\":\"ping\"") && !txt.contains("\"msg\"") { return }
    if pending { return }; pending = true
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { self.pending = false; refresh() }
  }
  func urlSession(_ s: URLSession, task: URLSessionTask, didCompleteWithError e: Error?) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 3) { self.start() }  // hub restarted: reconnect
  }
}
let live = Live(); live.start()
render(); panel.orderFrontRegardless(); refresh()
Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { _ in refresh() }
app.run()
